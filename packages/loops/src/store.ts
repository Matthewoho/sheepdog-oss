import { chmodSync, existsSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { LoopAutonomy } from './schema.js';

export type LoopPauseReason = 'manual' | 'hash_drift' | 'unapproved' | 'error_backoff' | null;

export interface LoopStateRow {
  readonly loopId: string;
  readonly autonomy: LoopAutonomy;
  readonly paused: boolean;
  readonly pauseReason: LoopPauseReason;
  readonly lastRunAt: number | null;
  readonly lastSuccessAt: number | null;
  readonly lastFindingAt: number | null;
  readonly nextDueAt: number | null;
  readonly consecutiveEmpty: number;
  readonly consecutiveErrors: number;
  readonly lastError: string | null;
  readonly updatedAt: number;
}

export type LoopItemStatus = 'active' | 'closed' | 'exempted';

export interface LoopItemRow {
  readonly loopId: string;
  readonly itemKey: string;
  readonly status: LoopItemStatus;
  readonly stage: string | null;
  readonly summary: string;
  readonly metadataJson: string | null;
  readonly nextCheckAt: number | null;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly closedAt: number | null;
}

export interface LoopRunRow {
  readonly runId: string;
  readonly loopId: string;
  readonly startedAt: number;
  readonly finishedAt: number | null;
  readonly status: 'running' | 'empty' | 'dispatched' | 'shadow' | 'error' | 'skipped_paused';
  readonly findingsCount: number;
  readonly summary: string | null;
  readonly errorMessage: string | null;
  readonly humanFeedback: string | null;
}

export interface LoopMemoryRow {
  readonly loopId: string;
  readonly memKey: string;
  readonly category: string;
  readonly value: string;
  readonly updatedAt: number;
}

export interface LoopHashRow {
  readonly loopId: string;
  readonly approvedSha256: string;
  readonly approvedAt: number;
  readonly approvedBy: string;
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

function parseAutonomy(raw: string): LoopAutonomy {
  if (raw === 'shadow' || raw === 'supervised' || raw === 'autonomous') {
    return raw;
  }
  return 'supervised';
}

function parsePauseReason(raw: string | null): LoopPauseReason {
  if (raw === 'manual' || raw === 'hash_drift' || raw === 'unapproved' || raw === 'error_backoff') {
    return raw;
  }
  return null;
}

function parseItemStatus(raw: string): LoopItemStatus {
  if (raw === 'active' || raw === 'closed' || raw === 'exempted') {
    return raw;
  }
  return 'active';
}

function parseRunStatus(raw: string): LoopRunRow['status'] {
  if (
    raw === 'running' ||
    raw === 'empty' ||
    raw === 'dispatched' ||
    raw === 'shadow' ||
    raw === 'error' ||
    raw === 'skipped_paused'
  ) {
    return raw;
  }
  return 'error';
}

/**
 * Single-writer SQLite persistence for `@sheepdog/loops`, sharing the `orchestrator.db`
 * `DatabaseSync` handle owned by `sd2-orchestrator` (I-007-7).
 */
export class LoopStore {
  private readonly db: DatabaseSync;
  readonly readOnly: boolean;

  constructor(db: DatabaseSync, options: { readonly readOnly?: boolean } = {}) {
    this.db = db;
    this.readOnly = options.readOnly === true;
    if (this.readOnly) {
      return;
    }
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS loop_state (
        loop_id TEXT PRIMARY KEY,
        autonomy TEXT NOT NULL DEFAULT 'supervised',
        paused INTEGER NOT NULL DEFAULT 0,
        pause_reason TEXT,
        last_run_at INTEGER,
        last_success_at INTEGER,
        last_finding_at INTEGER,
        next_due_at INTEGER,
        consecutive_empty INTEGER NOT NULL DEFAULT 0,
        consecutive_errors INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS loop_items (
        loop_id TEXT NOT NULL,
        item_key TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('active', 'closed', 'exempted')),
        stage TEXT,
        summary TEXT NOT NULL DEFAULT '',
        metadata_json TEXT,
        next_check_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        closed_at INTEGER,
        PRIMARY KEY (loop_id, item_key)
      );

      CREATE INDEX IF NOT EXISTS idx_loop_items_status
        ON loop_items(loop_id, status, updated_at DESC);

      CREATE TABLE IF NOT EXISTS loop_runs (
        run_id TEXT PRIMARY KEY,
        loop_id TEXT NOT NULL,
        started_at INTEGER NOT NULL,
        finished_at INTEGER,
        status TEXT NOT NULL,
        findings_count INTEGER NOT NULL DEFAULT 0,
        summary TEXT,
        error_message TEXT,
        human_feedback TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_loop_runs_loop_started
        ON loop_runs(loop_id, started_at DESC);

      CREATE TABLE IF NOT EXISTS loop_memory (
        loop_id TEXT NOT NULL,
        mem_key TEXT NOT NULL,
        category TEXT NOT NULL DEFAULT 'state',
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (loop_id, mem_key)
      );

      CREATE TABLE IF NOT EXISTS loop_hashes (
        loop_id TEXT PRIMARY KEY,
        approved_sha256 TEXT NOT NULL,
        approved_at INTEGER NOT NULL,
        approved_by TEXT NOT NULL
      );
    `);
  }

  ensureLoopState(loopId: string, defaultAutonomy: LoopAutonomy, now: number): LoopStateRow {
    const existing = this.getLoopState(loopId);
    if (existing !== undefined) {
      return existing;
    }
    this.db
      .prepare(
        `INSERT INTO loop_state (loop_id, autonomy, paused, updated_at) VALUES (?, ?, 0, ?)`,
      )
      .run(loopId, defaultAutonomy, now);
    const created = this.getLoopState(loopId);
    if (created === undefined) {
      throw new Error(`Failed to initialize loop_state for '${loopId}'`);
    }
    return created;
  }

  getLoopState(loopId: string): LoopStateRow | undefined {
    const row = this.db.prepare(`SELECT * FROM loop_state WHERE loop_id = ?`).get(loopId);
    if (row === undefined || row === null || typeof row !== 'object') return undefined;
    return this.mapStateRow(row);
  }

  listLoopStates(): readonly LoopStateRow[] {
    const rows = this.db.prepare(`SELECT * FROM loop_state ORDER BY loop_id ASC`).all();
    const out: LoopStateRow[] = [];
    for (const r of rows) {
      if (r !== null && typeof r === 'object') {
        out.push(this.mapStateRow(r));
      }
    }
    return out;
  }

  private mapStateRow(row: object): LoopStateRow {
    return {
      loopId: readStr(row, 'loop_id'),
      autonomy: parseAutonomy(readStr(row, 'autonomy')),
      paused: readNum(row, 'paused') === 1,
      pauseReason: parsePauseReason(readNullStr(row, 'pause_reason')),
      lastRunAt: readNullNum(row, 'last_run_at'),
      lastSuccessAt: readNullNum(row, 'last_success_at'),
      lastFindingAt: readNullNum(row, 'last_finding_at'),
      nextDueAt: readNullNum(row, 'next_due_at'),
      consecutiveEmpty: readNum(row, 'consecutive_empty'),
      consecutiveErrors: readNum(row, 'consecutive_errors'),
      lastError: readNullStr(row, 'last_error'),
      updatedAt: readNum(row, 'updated_at'),
    };
  }

  setAutonomy(loopId: string, autonomy: LoopAutonomy, now: number): void {
    this.ensureLoopState(loopId, autonomy, now);
    this.db
      .prepare(`UPDATE loop_state SET autonomy = ?, updated_at = ? WHERE loop_id = ?`)
      .run(autonomy, now, loopId);
  }

  setPaused(loopId: string, paused: boolean, reason: LoopPauseReason, now: number): void {
    this.ensureLoopState(loopId, 'supervised', now);
    this.db
      .prepare(
        `UPDATE loop_state SET paused = ?, pause_reason = ?, updated_at = ? WHERE loop_id = ?`,
      )
      .run(paused ? 1 : 0, paused ? reason : null, now, loopId);
  }

  updateRunOutcome(input: {
    readonly loopId: string;
    readonly now: number;
    readonly nextDueAt: number;
    readonly hasFindings: boolean;
    readonly errorMessage?: string;
  }): void {
    const prev = this.ensureLoopState(input.loopId, 'supervised', input.now);
    if (input.errorMessage !== undefined) {
      this.db
        .prepare(
          `UPDATE loop_state
           SET last_run_at = ?, next_due_at = ?, consecutive_errors = ?, last_error = ?, updated_at = ?
           WHERE loop_id = ?`,
        )
        .run(
          input.now,
          input.nextDueAt,
          prev.consecutiveErrors + 1,
          input.errorMessage.slice(0, 1000),
          input.now,
          input.loopId,
        );
      return;
    }
    this.db
      .prepare(
        `UPDATE loop_state
         SET last_run_at = ?, last_success_at = ?, last_finding_at = ?, next_due_at = ?,
             consecutive_empty = ?, consecutive_errors = 0, last_error = NULL, updated_at = ?
         WHERE loop_id = ?`,
      )
      .run(
        input.now,
        input.now,
        input.hasFindings ? input.now : prev.lastFindingAt,
        input.nextDueAt,
        input.hasFindings ? 0 : prev.consecutiveEmpty + 1,
        input.now,
        input.loopId,
      );
  }

  getApprovedHash(loopId: string): LoopHashRow | undefined {
    const row = this.db.prepare(`SELECT * FROM loop_hashes WHERE loop_id = ?`).get(loopId);
    if (row === undefined || row === null || typeof row !== 'object') return undefined;
    return {
      loopId: readStr(row, 'loop_id'),
      approvedSha256: readStr(row, 'approved_sha256'),
      approvedAt: readNum(row, 'approved_at'),
      approvedBy: readStr(row, 'approved_by'),
    };
  }

  approveHash(loopId: string, sha256: string, approvedBy: string, now: number): void {
    this.db
      .prepare(
        `INSERT INTO loop_hashes (loop_id, approved_sha256, approved_at, approved_by)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(loop_id) DO UPDATE SET
           approved_sha256 = excluded.approved_sha256,
           approved_at = excluded.approved_at,
           approved_by = excluded.approved_by`,
      )
      .run(loopId, sha256, now, approvedBy);
    // Clear hash_drift / unapproved pause if present
    const st = this.getLoopState(loopId);
    if (st !== undefined && (st.pauseReason === 'hash_drift' || st.pauseReason === 'unapproved')) {
      this.setPaused(loopId, false, null, now);
    }
  }

  upsertLoopItem(input: {
    readonly loopId: string;
    readonly itemKey: string;
    readonly status: LoopItemStatus;
    readonly stage?: string | null;
    readonly summary?: string;
    readonly metadataJson?: string | null;
    readonly nextCheckAt?: number | null;
    readonly now: number;
  }): LoopItemRow {
    const existing = this.getLoopItem(input.loopId, input.itemKey);
    const createdAt = existing?.createdAt ?? input.now;
    const summary = input.summary ?? existing?.summary ?? '';
    const stage = input.stage !== undefined ? input.stage : (existing?.stage ?? null);
    const metadataJson =
      input.metadataJson !== undefined ? input.metadataJson : (existing?.metadataJson ?? null);
    const nextCheckAt =
      input.nextCheckAt !== undefined ? input.nextCheckAt : (existing?.nextCheckAt ?? null);
    const closedAt =
      input.status === 'active'
        ? null
        : existing?.status === input.status && existing.closedAt !== null
          ? existing.closedAt
          : input.now;

    this.db
      .prepare(
        `INSERT INTO loop_items (
           loop_id, item_key, status, stage, summary, metadata_json, next_check_at, created_at, updated_at, closed_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(loop_id, item_key) DO UPDATE SET
           status = excluded.status,
           stage = excluded.stage,
           summary = excluded.summary,
           metadata_json = excluded.metadata_json,
           next_check_at = excluded.next_check_at,
           updated_at = excluded.updated_at,
           closed_at = excluded.closed_at`,
      )
      .run(
        input.loopId,
        input.itemKey,
        input.status,
        stage,
        summary,
        metadataJson,
        nextCheckAt,
        createdAt,
        input.now,
        closedAt,
      );
    const saved = this.getLoopItem(input.loopId, input.itemKey);
    if (saved === undefined) {
      throw new Error(`Failed to upsert loop_item '${input.loopId}:${input.itemKey}'`);
    }
    return saved;
  }

  getLoopItem(loopId: string, itemKey: string): LoopItemRow | undefined {
    const row = this.db
      .prepare(`SELECT * FROM loop_items WHERE loop_id = ? AND item_key = ?`)
      .get(loopId, itemKey);
    if (row === undefined || row === null || typeof row !== 'object') return undefined;
    return this.mapItemRow(row);
  }

  listLoopItems(loopId: string, status?: LoopItemStatus): readonly LoopItemRow[] {
    const rows =
      status !== undefined
        ? this.db
            .prepare(
              `SELECT * FROM loop_items WHERE loop_id = ? AND status = ? ORDER BY updated_at DESC, item_key ASC`,
            )
            .all(loopId, status)
        : this.db
            .prepare(
              `SELECT * FROM loop_items WHERE loop_id = ? ORDER BY updated_at DESC, item_key ASC`,
            )
            .all(loopId);
    const out: LoopItemRow[] = [];
    for (const r of rows) {
      if (r !== null && typeof r === 'object') {
        out.push(this.mapItemRow(r));
      }
    }
    return out;
  }

  private mapItemRow(row: object): LoopItemRow {
    return {
      loopId: readStr(row, 'loop_id'),
      itemKey: readStr(row, 'item_key'),
      status: parseItemStatus(readStr(row, 'status')),
      stage: readNullStr(row, 'stage'),
      summary: readStr(row, 'summary'),
      metadataJson: readNullStr(row, 'metadata_json'),
      nextCheckAt: readNullNum(row, 'next_check_at'),
      createdAt: readNum(row, 'created_at'),
      updatedAt: readNum(row, 'updated_at'),
      closedAt: readNullNum(row, 'closed_at'),
    };
  }

  recordRunStart(runId: string, loopId: string, startedAt: number): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO loop_runs (run_id, loop_id, started_at, status, findings_count)
         VALUES (?, ?, ?, 'running', 0)`,
      )
      .run(runId, loopId, startedAt);
  }

  recordRunFinish(input: {
    readonly runId: string;
    readonly finishedAt: number;
    readonly status: LoopRunRow['status'];
    readonly findingsCount: number;
    readonly summary?: string;
    readonly errorMessage?: string;
  }): void {
    this.db
      .prepare(
        `UPDATE loop_runs
         SET finished_at = ?, status = ?, findings_count = ?, summary = ?, error_message = ?
         WHERE run_id = ?`,
      )
      .run(
        input.finishedAt,
        input.status,
        input.findingsCount,
        input.summary ?? null,
        input.errorMessage ?? null,
        input.runId,
      );
  }

  recordRunFeedback(runId: string, feedback: string): void {
    this.db
      .prepare(`UPDATE loop_runs SET human_feedback = ? WHERE run_id = ?`)
      .run(feedback, runId);
  }

  listRuns(loopId: string, limit = 20): readonly LoopRunRow[] {
    const rows = this.db
      .prepare(`SELECT * FROM loop_runs WHERE loop_id = ? ORDER BY started_at DESC LIMIT ?`)
      .all(loopId, limit);
    const out: LoopRunRow[] = [];
    for (const r of rows) {
      if (r !== null && typeof r === 'object') {
        out.push({
          runId: readStr(r, 'run_id'),
          loopId: readStr(r, 'loop_id'),
          startedAt: readNum(r, 'started_at'),
          finishedAt: readNullNum(r, 'finished_at'),
          status: parseRunStatus(readStr(r, 'status')),
          findingsCount: readNum(r, 'findings_count'),
          summary: readNullStr(r, 'summary'),
          errorMessage: readNullStr(r, 'error_message'),
          humanFeedback: readNullStr(r, 'human_feedback'),
        });
      }
    }
    return out;
  }

  upsertMemory(
    loopId: string,
    memKey: string,
    value: string,
    category: string,
    now: number,
    exportLoopDir?: string,
  ): void {
    this.db
      .prepare(
        `INSERT INTO loop_memory (loop_id, mem_key, category, value, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(loop_id, mem_key) DO UPDATE SET
           category = excluded.category,
           value = excluded.value,
           updated_at = excluded.updated_at`,
      )
      .run(loopId, memKey, category, value, now);
    if (exportLoopDir !== undefined && existsSync(exportLoopDir)) {
      this.exportReadOnlyMemoryMarkdown(loopId, exportLoopDir);
    }
  }

  listMemory(loopId: string): readonly LoopMemoryRow[] {
    const rows = this.db
      .prepare(`SELECT * FROM loop_memory WHERE loop_id = ? ORDER BY updated_at DESC, mem_key ASC`)
      .all(loopId);
    const out: LoopMemoryRow[] = [];
    for (const r of rows) {
      if (r !== null && typeof r === 'object') {
        out.push({
          loopId: readStr(r, 'loop_id'),
          memKey: readStr(r, 'mem_key'),
          category: readStr(r, 'category'),
          value: readStr(r, 'value'),
          updatedAt: readNum(r, 'updated_at'),
        });
      }
    }
    return out;
  }

  /**
   * Exports read-only `<loopDir>/MEMORY.md` atomically from `loop_memory` (single-writer truth in SQLite).
   * `MEMORY.md` is excluded from whole-directory SHA-256 hash lock so memory updates never trip hash drift.
   */
  exportReadOnlyMemoryMarkdown(loopId: string, loopDir: string): void {
    const entries = this.listMemory(loopId);
    const lines: string[] = [
      `# Loop Memory Export: ${loopId}`,
      '',
      '> Auto-generated read-only export from `orchestrator.db` (`loop_memory`). Do not edit manually.',
      '',
    ];
    for (const e of entries) {
      lines.push(`## [${e.category}] ${e.memKey}`, '', e.value, '');
    }
    const targetPath = join(loopDir, 'MEMORY.md');
    const tmpPath = `${targetPath}.tmp.${String(process.pid)}`;
    if (existsSync(targetPath)) {
      try {
        chmodSync(targetPath, 0o600);
      } catch {
        // ignore
      }
    }
    writeFileSync(tmpPath, `${lines.join('\n')}\n`, { encoding: 'utf8', mode: 0o600 });
    renameSync(tmpPath, targetPath);
    try {
      chmodSync(targetPath, 0o444);
    } catch {
      // ignore
    }
  }

  clearLoopState(loopId: string, now: number): void {
    this.db.prepare(`DELETE FROM loop_items WHERE loop_id = ?`).run(loopId);
    this.db.prepare(`DELETE FROM loop_runs WHERE loop_id = ?`).run(loopId);
    this.db.prepare(`DELETE FROM loop_memory WHERE loop_id = ?`).run(loopId);
    this.db
      .prepare(
        `UPDATE loop_state
         SET last_run_at = NULL, last_success_at = NULL, last_finding_at = NULL,
             next_due_at = NULL, consecutive_empty = 0, consecutive_errors = 0,
             last_error = NULL, updated_at = ?
         WHERE loop_id = ?`,
      )
      .run(now, loopId);
  }
}
