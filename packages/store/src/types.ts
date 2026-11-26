import { z } from 'zod';

export const STORE_FORMAT_VERSION = 1;
export const SUPPORTED_EVENT_VERSION = 1;

const NonEmptyStringSchema = z
  .string()
  .min(1)
  .refine((s) => s.trim().length > 0, 'Must not be blank');

const NonNegIntSchema = z
  .number()
  .int()
  .min(0)
  .refine((n) => Number.isSafeInteger(n) && !Object.is(n, -0), 'Must be a non-negative safe integer');

/** Generic JSON-serializable event envelope stored in `events.body`. */
export const StoredEventEnvelopeSchema = z
  .object({
    type: NonEmptyStringSchema,
    v: z.number().int(),
    at: NonNegIntSchema,
    causedBy: NonEmptyStringSchema,
    actor: NonEmptyStringSchema,
    payload: z.unknown(),
  })
  .strict()
  .refine((val) => Object.hasOwn(val, 'payload'), 'Event payload is required');

export type StoredEventEnvelope = z.infer<typeof StoredEventEnvelopeSchema>;

export const StoredRejectionSchema = z
  .object({
    code: NonEmptyStringSchema,
    message: z.string(),
    details: z.unknown().optional(),
  })
  .strict();

export type StoredRejection = z.infer<typeof StoredRejectionSchema>;

/** Dependency-injected deterministic persistence hooks (empty in production). */
export interface StorePersistenceHooks {
  readonly onEventsHalfWritten?: () => void;
  readonly onBeforeCommit?: () => void;
  readonly onSnapshotHalfWritten?: () => void;
}

export interface OpenStoreOptions {
  readonly dataDir: string;
  readonly readOnly?: boolean;
  readonly now?: () => number;
  readonly hooks?: StorePersistenceHooks;
}

export interface AppendAcceptedCommandInput {
  readonly outcome: 'accepted';
  readonly id: string;
  readonly bodyBytes: Uint8Array;
  readonly bodyHash: string;
  readonly principal: string;
  readonly at: number;
  readonly queuedAt?: number;
  readonly events: ReadonlyArray<StoredEventEnvelope>;
}

export interface AppendRejectedCommandInput {
  readonly outcome: 'rejected';
  readonly id: string;
  readonly bodyBytes: Uint8Array;
  readonly bodyHash: string;
  readonly principal: string;
  readonly at: number;
  readonly queuedAt?: number;
  readonly rejection: StoredRejection;
}

export type AppendCommandInput = AppendAcceptedCommandInput | AppendRejectedCommandInput;

export interface StoredEventRecord {
  readonly seq: number;
  readonly commandId: string;
  readonly idx: number;
  readonly type: string;
  readonly v: number;
  readonly at: number;
  readonly actor: string;
  readonly body: string;
  readonly event: StoredEventEnvelope;
}

export interface StoredCommandRecord {
  readonly id: string;
  readonly bodyHash: string;
  readonly body: string;
  readonly principal: string;
  readonly at: number;
  readonly queuedAt: number | null;
  readonly outcome: 'accepted' | 'rejected';
  readonly rejection: StoredRejection | null;
  readonly firstSeq: number | null;
  readonly lastSeq: number | null;
  readonly events: readonly StoredEventRecord[];
}

export interface SnapshotRecord {
  readonly seq: number;
  readonly fingerprint: string;
  readonly stateJson: string;
  readonly createdAt: number;
}

export interface WriteSnapshotInput {
  readonly seq: number;
  readonly fingerprint: string;
  readonly stateJson: string;
  readonly createdAt: number;
}

export interface StoreMeta {
  readonly formatVersion: number;
  readonly ledgerId: string;
  readonly createdAt: number;
}

export interface StoreHead {
  readonly lastSeq: number;
  readonly lastAt: number;
  readonly commandCount: number;
}

export interface StoreVerificationSnapshot {
  readonly present: boolean;
  readonly seq?: number;
  readonly fingerprint?: string;
  readonly stateJson?: string;
  readonly createdAt?: number;
}

export interface StoreConnectionPragmas {
  readonly journalMode: string;
  readonly synchronous: number;
  readonly foreignKeys: number;
  readonly busyTimeout: number;
}

export interface StoreStructuralVerification {
  readonly ok: boolean;
  readonly errors: readonly string[];
  readonly lastSeq: number;
  readonly commandCount: number;
  readonly meta: StoreMeta | null;
  readonly snapshot: StoreVerificationSnapshot;
}

export interface EventStore {
  readonly dataDir: string;
  readonly dbPath: string;
  readonly readOnly: boolean;
  getMeta(): StoreMeta;
  getHead(): StoreHead;
  getPragmas(): StoreConnectionPragmas;
  appendCommand(input: AppendCommandInput): StoredCommandRecord;
  appendCommandBatch(inputs: readonly AppendCommandInput[]): readonly StoredCommandRecord[];
  getCommand(commandId: string): StoredCommandRecord | undefined;
  readEventsAfter(
    afterSeq: number,
    limit: number,
  ): { readonly events: readonly StoredEventRecord[]; readonly lastSeq: number };
  readSnapshot(): SnapshotRecord | undefined;
  writeSnapshot(input: WriteSnapshotInput): void;
  deleteSnapshot(): void;
  verifyStructural(
    onEventBatch?: (events: readonly StoredEventRecord[]) => void,
  ): StoreStructuralVerification;
  close(): void;
}
