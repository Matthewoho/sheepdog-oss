import type {
  SignalAttachment,
  SignalChannel,
  SignalContentType,
  SignalRefs,
  SignalSender,
} from '@sheepdog/kernel';

export type Cursor = Readonly<Record<string, unknown>>;

/**
 * Signal metadata without fields managed by `@sheepdog/intake` (`signalId`, `bodyHash`, `bodyBytes`).
 */
export interface SignalSkeletonBase {
  readonly source: string;
  readonly sourceId: string;
  readonly channel: SignalChannel;
  readonly sender: SignalSender;
  readonly sentAt: number;
  readonly refs: SignalRefs;
  readonly contentType: SignalContentType;
  readonly attachments?: readonly SignalAttachment[];
}

export type SourceRecord =
  | {
      readonly kind: 'upsert';
      readonly sourceId: string;
      readonly skeleton: SignalSkeletonBase;
      readonly body: string;
    }
  | {
      readonly kind: 'gone';
      readonly sourceId: string;
      readonly skeleton?: SignalSkeletonBase;
    }
  | {
      readonly kind: 'skip';
      readonly sourceId: string;
      readonly reason: string;
    };

export interface SourcePollResult {
  readonly records: readonly SourceRecord[];
  readonly next: Cursor;
  readonly hasMore?: boolean;
}

export interface SourceScanResult {
  readonly totalRows: number;
  readonly records: readonly SourceRecord[];
  readonly badMentionsJsonCount?: number;
  readonly otherContentTypeByMsgType?: Readonly<Record<string, number>>;
}

export interface SourceAdapter {
  readonly name: string;
  poll(cursor: Cursor | null): Promise<SourcePollResult>;
  scanForReport?(): Promise<SourceScanResult>;
}

/** Thrown when a source contract violation is permanent (e.g., required schema column missing). */
export class FatalSourceContractError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FatalSourceContractError';
  }
}

export interface IntakeHooks {
  readonly onBatchHalfProcessed?: () => Promise<void> | void;
  readonly onBeforeCursorSave?: () => Promise<void> | void;
}

export interface IntakeRedactMismatch {
  readonly sourceId: string;
  readonly expectedRedacted: boolean;
  readonly actualRedacted: boolean;
}

export interface IntakeBodyHashMismatch {
  readonly sourceId: string;
  readonly expectedHash: string;
  readonly actualHash: string;
}

export interface IntakeReconciliationReport {
  readonly ok: boolean;
  readonly source: string;
  readonly ledgerSeq: number;
  readonly sourceTotalRows: number;
  readonly expectedCount: number;
  readonly receivedCount: number;
  readonly missing: readonly string[];
  readonly unexpectedIngestedSkipped: readonly string[];
  readonly vanishedAtSource: number;
  readonly redactMismatch: readonly IntakeRedactMismatch[];
  readonly bodyHashMismatch: readonly IntakeBodyHashMismatch[];
  readonly skippedByReason: Readonly<Record<string, number>>;
  readonly truncatedCount: number;
  readonly badMentionsJsonCount: number;
  readonly otherContentTypeByMsgType: Readonly<Record<string, number>>;
}
