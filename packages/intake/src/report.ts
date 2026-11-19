import { connectDaemon } from '@sheepdog/client';
import { EventSchema } from '@sheepdog/kernel';
import { compareIds } from './sort-helper.js';
import { makeSignalId, prepareUpsertBody } from './ids-and-truncate.js';
import type {
  Cursor,
  IntakeBodyHashMismatch,
  IntakeReconciliationReport,
  IntakeRedactMismatch,
  SourceAdapter,
  SourceRecord,
  SourceScanResult,
} from './types.js';

export interface GenerateReportOptions {
  readonly dataDir: string;
  readonly token: string;
  readonly adapter: SourceAdapter;
}

interface LedgerSignalState {
  readonly sourceId: string;
  redacted: boolean;
  bodyHash: string;
}

interface ExpectedSourceEntry {
  readonly redacted: boolean;
  readonly bodyHash: string | null;
}

async function scanViaPollFallback(adapter: SourceAdapter): Promise<SourceScanResult> {
  const byId = new Map<string, SourceRecord>();
  let cursor: Cursor | null = null;
  while (true) {
    const batch = await adapter.poll(cursor);
    for (const rec of batch.records) {
      byId.set(rec.sourceId, rec);
    }
    cursor = batch.next;
    if (batch.hasMore === false || (batch.hasMore === undefined && batch.records.length === 0)) {
      break;
    }
  }
  const records = Array.from(byId.values());
  return {
    totalRows: records.length,
    records,
    badMentionsJsonCount: 0,
  };
}

/**
 * Read-only reconciliation comparing the source's current snapshot against all events
 * in `@sheepdog/daemon` for `options.adapter.name`.
 */
export async function generateReconciliationReport(
  options: GenerateReportOptions,
): Promise<IntakeReconciliationReport> {
  if (typeof options.dataDir !== 'string' || options.dataDir.trim().length === 0) {
    throw new Error('dataDir is required and has no default');
  }
  if (typeof options.token !== 'string' || options.token.trim().length === 0) {
    throw new Error('token is required');
  }

  const scan =
    options.adapter.scanForReport !== undefined
      ? await options.adapter.scanForReport()
      : await scanViaPollFallback(options.adapter);

  const ledgerSignals = new Map<string, LedgerSignalState>();
  const ledgerBySignalId = new Map<string, LedgerSignalState>();
  const { connection } = await connectDaemon({
    dataDir: options.dataDir,
    token: options.token,
  });
  let ledgerSeq = 0;
  try {
    let afterSeq = 0;
    while (true) {
      const page = await connection.readEvents(afterSeq, 1000);
      ledgerSeq = page.lastSeq;
      if (page.events.length === 0) {
        break;
      }
      for (const item of page.events) {
        const ev = EventSchema.parse(item.event);
        if (ev.type === 'signal.recorded') {
          const skel = ev.payload.skeleton;
          if (skel.source === options.adapter.name) {
            const entry: LedgerSignalState = {
              sourceId: skel.sourceId,
              redacted: false,
              bodyHash: skel.bodyHash,
            };
            ledgerSignals.set(skel.sourceId, entry);
            ledgerBySignalId.set(skel.signalId, entry);
          }
        } else if (ev.type === 'signal.revised') {
          const existing = ledgerBySignalId.get(ev.payload.signalId);
          if (existing !== undefined) {
            existing.bodyHash = ev.payload.bodyHash;
          }
        } else if (ev.type === 'signal.redacted') {
          const existing = ledgerBySignalId.get(ev.payload.signalId);
          if (existing !== undefined) {
            existing.redacted = true;
          }
        }
        afterSeq = item.seq;
      }
      if (afterSeq >= page.lastSeq) {
        break;
      }
    }
  } finally {
    await connection.close().catch(() => undefined);
  }

  const expected = new Map<string, ExpectedSourceEntry>();
  const skippedSourceIds = new Set<string>();
  const skippedByReason: Record<string, number> = {};
  let truncatedCount = 0;

  for (const rec of scan.records) {
    if (rec.kind === 'skip') {
      const prev = Object.hasOwn(skippedByReason, rec.reason)
        ? (skippedByReason[rec.reason] ?? 0)
        : 0;
      skippedByReason[rec.reason] = prev + 1;
      if (rec.sourceId.trim().length > 0) {
        skippedSourceIds.add(rec.sourceId);
      }
      continue;
    }
    if (rec.kind === 'gone') {
      expected.set(rec.sourceId, { redacted: true, bodyHash: null });
      continue;
    }
    const signalId = makeSignalId(options.adapter.name, rec.sourceId);
    const prepared = prepareUpsertBody(signalId, rec.skeleton, rec.body);
    if (prepared.truncated) {
      truncatedCount += 1;
    }
    expected.set(rec.sourceId, { redacted: false, bodyHash: prepared.bodyHash });
  }

  const missing: string[] = [];
  const unexpectedIngestedSkipped: string[] = [];
  let vanishedAtSource = 0;
  const redactMismatch: IntakeRedactMismatch[] = [];
  const bodyHashMismatch: IntakeBodyHashMismatch[] = [];

  for (const [sourceId, exp] of expected.entries()) {
    const act = ledgerSignals.get(sourceId);
    if (act === undefined) {
      missing.push(sourceId);
      continue;
    }
    if (exp.redacted !== act.redacted) {
      redactMismatch.push({
        sourceId,
        expectedRedacted: exp.redacted,
        actualRedacted: act.redacted,
      });
      continue;
    }
    if (!exp.redacted && exp.bodyHash !== null && exp.bodyHash !== act.bodyHash) {
      bodyHashMismatch.push({
        sourceId,
        expectedHash: exp.bodyHash,
        actualHash: act.bodyHash,
      });
    }
  }

  for (const sourceId of ledgerSignals.keys()) {
    if (!expected.has(sourceId)) {
      if (skippedSourceIds.has(sourceId)) {
        unexpectedIngestedSkipped.push(sourceId);
      } else {
        vanishedAtSource += 1;
      }
    }
  }

  missing.sort(compareIds);
  unexpectedIngestedSkipped.sort(compareIds);
  redactMismatch.sort((a, b) => compareIds(a.sourceId, b.sourceId));
  bodyHashMismatch.sort((a, b) => compareIds(a.sourceId, b.sourceId));

  const sortedSkippedByReason: Record<string, number> = {};
  for (const reason of Object.keys(skippedByReason).sort(compareIds)) {
    const val = skippedByReason[reason];
    if (val !== undefined) {
      sortedSkippedByReason[reason] = val;
    }
  }

  const rawOtherTypes = scan.otherContentTypeByMsgType ?? {};
  const sortedOtherTypes: Record<string, number> = {};
  for (const msgType of Object.keys(rawOtherTypes).sort(compareIds)) {
    const val = rawOtherTypes[msgType];
    if (val !== undefined) {
      sortedOtherTypes[msgType] = val;
    }
  }

  const ok =
    missing.length === 0 &&
    unexpectedIngestedSkipped.length === 0 &&
    redactMismatch.length === 0 &&
    bodyHashMismatch.length === 0;

  return {
    ok,
    source: options.adapter.name,
    ledgerSeq,
    sourceTotalRows: scan.totalRows,
    expectedCount: expected.size,
    receivedCount: ledgerSignals.size,
    missing,
    unexpectedIngestedSkipped,
    vanishedAtSource,
    redactMismatch,
    bodyHashMismatch,
    skippedByReason: sortedSkippedByReason,
    truncatedCount,
    badMentionsJsonCount: scan.badMentionsJsonCount ?? 0,
    otherContentTypeByMsgType: sortedOtherTypes,
  };
}
