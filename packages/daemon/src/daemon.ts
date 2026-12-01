import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
} from 'node:fs';
import { createConnection, createServer, type Server, type Socket } from 'node:net';
import { basename, join, resolve } from 'node:path';
import {
  CommandResultParamsSchema,
  EventsReadParamsSchema,
  HealthParamsSchema,
  HelloParamsSchema,
  MAX_IPC_REQUEST_BYTES,
  NdjsonLineReader,
  ProtocolEventSchema,
  QueueFileSchema,
  QueryItemParamsSchema,
  QueryObligationParamsSchema,
  QueryStateParamsSchema,
  SignalBodyParamsSchema,
  SignalGetParamsSchema,
  SignalIngestParamsSchema,
  SubmittedCommandEnvelopeSchema,
  TokenMintEphemeralLambParamsSchema,
  extractRawCommandSlice,
  extractRequestIdFromHead,
  hasDuplicateJsonKeys,
  parsePrincipal,
  validateSocketPath,
  verifyQueueHmacEntryWithTokens,
  type IpcErrorCode,
  type SubmitResult,
  type SubmittedCommandEnvelope,
} from '@sheepdog/client/protocol';
import {
  CommandSchema,
  EMPTY_BODY_SHA256,
  EventSchema,
  StateSchema,
  decide,
  evolve,
  getItem,
  getObligation,
  getObligationHolders,
  getSignal,
  initialState,
  isSignalBodyAvailable,
  itemProgress,
  type Event,
  type Rejection,
  type SignalSkeleton,
  type State,
} from '@sheepdog/kernel';
import {
  openStore,
  sha256Hex,
  type AppendCommandInput,
  type EventStore,
  type StorePersistenceHooks,
  type StoredCommandRecord,
  type StoredEventEnvelope,
  type StoredEventRecord,
} from '@sheepdog/store';
import {
  BodiesStoreAbortError,
  openBodiesStore,
  type BodiesBusyRetryCallback,
  type BodiesStore,
} from './bodies-store.js';
import {
  isCommandAuthorizedForPrincipal,
  isMethodAuthorizedForPrincipal,
  validateCommandPayloadForPrincipal,
} from './capabilities.js';
import { createStderrLogger, type JsonLogger } from './logger.js';
import {
  authenticateTokenEntry,
  collectStoredSecretsForRedaction,
  createEphemeralTokenRegistry,
  isReservedInternalPrincipal,
  readTokens,
  type AuthenticatedPrincipal,
  type EphemeralPrincipalMeta,
  type EphemeralTokenRegistration,
} from './tokens.js';
import { EXPECTED_SNAPSHOT_FINGERPRINT } from './verify.js';
import { acquireWriterLock, isProcessAlive, type WriterLockHandle } from './writer-lock.js';

export interface PersistenceHooks extends StorePersistenceHooks {
  readonly onAfterCommitBeforeReply?: () => void;
  readonly onAfterCommitBeforeQueueUnlink?: () => void;
  readonly onBeforePostCommitEvolve?: (seq: number) => void;
  readonly onAfterBodyWriteBeforeCommit?: () => void;
  readonly onAfterEventCommitBeforeBodyDelete?: () => void;
}

export interface DaemonBatchCommandInput {
  readonly id: string;
  readonly type: string;
  readonly actor: string;
  readonly expectedRev?: number;
  readonly payload: unknown;
  readonly principal: string;
}

export type DaemonBatchVerifyResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string };

export type DaemonBatchSubmitOutcome =
  | {
      readonly ok: true;
      readonly committed: boolean;
      readonly results: readonly SubmitResult[];
    }
  | {
      readonly ok: false;
      readonly committed: false;
      readonly reason: string;
      readonly results: readonly SubmitResult[];
    };

export interface DaemonInternalSignalIngestInput {
  readonly id: string;
  readonly principal: string;
  readonly skeleton: SignalSkeleton;
  readonly body: string;
}

export interface DaemonExtensionContext {
  readonly dataDir: string;
  readonly clock: () => number;
  readonly logger: JsonLogger;
  getState(): State;
  getSeq(): number;
  getCommandRecord(commandId: string): StoredCommandRecord | undefined;
  readEventsAfter?(
    afterSeq: number,
    limit: number,
  ): { readonly events: readonly StoredEventRecord[]; readonly lastSeq: number };
  getEphemeralPrincipalMeta(principal: string): EphemeralPrincipalMeta | null;
  readSignalBody(
    signalId: string,
    rev?: number,
  ): { readonly body: string; readonly rev: number } | undefined;
  ingestSignalInternal(input: DaemonInternalSignalIngestInput): Promise<SubmitResult>;
  submitInternal(input: DaemonBatchCommandInput): Promise<SubmitResult>;
  submitBatchInternal(
    inputs: readonly DaemonBatchCommandInput[],
    options?: {
      readonly verifyBatch?: (
        draftState: State,
        draftEventsPerCommand: ReadonlyArray<readonly Event[]>,
      ) => DaemonBatchVerifyResult;
    },
  ): Promise<DaemonBatchSubmitOutcome>;
}

export type DaemonExtensionRpcResponse =
  | { readonly ok: true; readonly result: unknown }
  | { readonly ok: false; readonly code: IpcErrorCode; readonly message: string };

export interface DaemonRpcExtension {
  readonly methods: readonly string[];
  onStartup?(ctx: DaemonExtensionContext): Promise<void> | void;
  handleMethod(
    method: string,
    rawParams: unknown,
    principal: string,
    ctx: DaemonExtensionContext,
  ): Promise<DaemonExtensionRpcResponse>;
  onCommittedEvents?(events: readonly Event[], ctx: DaemonExtensionContext): void;
  onShutdown?(): Promise<void> | void;
}

export interface DaemonOptions {
  readonly dataDir: string;
  readonly clock?: () => number;
  readonly tickIntervalMs?: number;
  readonly queuePollIntervalMs?: number;
  readonly snapshotEveryEvents?: number;
  readonly bodyRetentionMs?: number;
  readonly bodyRetentionIntervalMs?: number;
  readonly startupBusyTimeoutMs?: number;
  readonly prolongedLockErrorMs?: number;
  readonly signal?: AbortSignal;
  readonly maxConsecutiveStorageFailures?: number;
  readonly hooks?: PersistenceHooks;
  readonly rpcExtensions?: readonly DaemonRpcExtension[];
  readonly ephemeralTokens?: readonly EphemeralTokenRegistration[];
  readonly logSink?: (line: string) => void;
  readonly onFatalExit?: (code: number) => void;
}

export interface DaemonHandle {
  readonly dataDir: string;
  readonly sockPath: string;
  getSeq(): number;
  registerEphemeralToken(reg: EphemeralTokenRegistration): void;
  stop(): Promise<void>;
}

interface ParsedQueueEntry {
  readonly filePath: string;
  readonly fileName: string;
  readonly commandId: string;
  readonly rawCommandText: string;
  readonly queuedAt: number;
  readonly principal: string;
  readonly capabilities?: readonly string[];
  readonly envelope: SubmittedCommandEnvelope;
}

type CommandPipelineOutcome =
  | {
      readonly kind: 'ok';
      readonly result: SubmitResult;
      readonly newlyCommitted: boolean;
      readonly postCommitBodyWait?: Promise<void>;
    }
  | { readonly kind: 'rpc_error'; readonly code: IpcErrorCode; readonly message: string }
  | { readonly kind: 'storage_error'; readonly message: string }
  | { readonly kind: 'fatal_evolve_error'; readonly seq: number; readonly message: string };

interface ConnectionState {
  authenticatedToken: string | null;
}

interface IngestBodyContext {
  readonly kind: 'record' | 'revise';
  readonly signalId: string;
  readonly body: string;
  readonly bodyHash: string;
  readonly sentAt?: number;
}

const DEFAULT_BODY_RETENTION_INTERVAL_MS = 600_000;

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return val !== null && typeof val === 'object' && !Array.isArray(val);
}

function readOwnProp(obj: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(obj, key) ? obj[key] : undefined;
}

function isDirectSignalBodyCommand(type: string): boolean {
  return type === 'signal.record' || type === 'signal.revise';
}

type ExtractSignalIngestMetaResult =
  | {
      readonly ok: true;
      readonly kind: 'record' | 'revise';
      readonly signalId: unknown;
      readonly claimedHash: unknown;
      readonly claimedBytes: unknown;
      readonly sentAt?: unknown;
    }
  | { readonly ok: false; readonly message: string };

function extractSignalIngestMeta(envelope: SubmittedCommandEnvelope): ExtractSignalIngestMetaResult {
  if (!isPlainRecord(envelope.payload)) {
    return { ok: false, message: `${envelope.type} payload must be an object` };
  }
  if (envelope.type === 'signal.record') {
    const skeleton = readOwnProp(envelope.payload, 'skeleton');
    if (!isPlainRecord(skeleton)) {
      return { ok: false, message: 'signal.record payload.skeleton must be an object' };
    }
    return {
      ok: true,
      kind: 'record',
      signalId: readOwnProp(skeleton, 'signalId'),
      claimedHash: readOwnProp(skeleton, 'bodyHash'),
      claimedBytes: readOwnProp(skeleton, 'bodyBytes'),
      sentAt: readOwnProp(skeleton, 'sentAt'),
    };
  }
  return {
    ok: true,
    kind: 'revise',
    signalId: readOwnProp(envelope.payload, 'signalId'),
    claimedHash: readOwnProp(envelope.payload, 'bodyHash'),
    claimedBytes: readOwnProp(envelope.payload, 'bodyBytes'),
  };
}

function compareCodePoints(a: string, b: string): number {
  if (a === b) {
    return 0;
  }
  return a < b ? -1 : 1;
}

function ensureDir0700(dirPath: string): void {
  mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  const stats = statSync(dirPath);
  if (!stats.isDirectory()) {
    throw new Error(`Path '${dirPath}' exists and is not a directory`);
  }
  if ((stats.mode & 0o777) !== 0o700) {
    chmodSync(dirPath, 0o700);
  }
}

function probeUnixSocketAlive(sockPath: string): Promise<boolean> {
  return new Promise((resolveProbe) => {
    const probe = createConnection(sockPath);
    let settled = false;
    const finish = (alive: boolean): void => {
      if (!settled) {
        settled = true;
        probe.removeAllListeners();
        probe.destroy();
        resolveProbe(alive);
      }
    };
    probe.once('connect', () => finish(true));
    probe.once('error', () => finish(false));
  });
}

function storedCommandToSubmitResult(rec: StoredCommandRecord): SubmitResult {
  if (rec.outcome === 'accepted') {
    const base: SubmitResult = {
      outcome: 'accepted',
      events: rec.events.map((ev) => ProtocolEventSchema.parse(ev.event)),
      at: rec.at,
      ...(rec.firstSeq !== null && rec.lastSeq !== null
        ? { firstSeq: rec.firstSeq, lastSeq: rec.lastSeq }
        : {}),
    };
    return base;
  }
  if (rec.rejection === null) {
    throw new Error(`Rejected command '${rec.id}' is missing rejection payload`);
  }
  return {
    outcome: 'rejected',
    rejection: rec.rejection,
    at: rec.at,
  };
}

function toStoredEnvelope(ev: Event): StoredEventEnvelope {
  return {
    type: ev.type,
    v: ev.v,
    at: ev.at,
    causedBy: ev.causedBy,
    actor: ev.actor,
    payload: ev.payload,
  };
}

function isActorAuthorizedForPrincipal(principal: string, actor: string): boolean {
  const parsed = parsePrincipal(principal);
  if (parsed.kind === 'party') {
    return actor === parsed.partyId;
  }
  return actor === 'system';
}

function moveQueueFileToRejected(
  filePath: string,
  rejectedDir: string,
  isSymlink = false,
): string {
  ensureDir0700(rejectedDir);
  const name = basename(filePath);
  let target = join(rejectedDir, name);
  if (existsSync(target)) {
    target = join(rejectedDir, `${String(Date.now())}-${name}`);
  }
  renameSync(filePath, target);
  if (!isSymlink) {
    chmodSync(target, 0o600);
  }
  return target;
}

/**
 * Starts the single-writer `@sheepdog/daemon` for `options.dataDir` following the exact
 * startup order of Spec §3.1.
 */
export async function startDaemon(options: DaemonOptions): Promise<DaemonHandle> {
  if (typeof options.dataDir !== 'string' || options.dataDir.trim().length === 0) {
    throw new Error('dataDir is required and has no default');
  }

  const dataDir = resolve(options.dataDir);
  const sockPath = join(dataDir, 'sock');
  validateSocketPath(sockPath);

  const clock = options.clock ?? (() => Date.now());
  const tickIntervalMs = options.tickIntervalMs ?? 1000;
  const queuePollIntervalMs = options.queuePollIntervalMs ?? 2000;
  const snapshotEveryEvents = options.snapshotEveryEvents ?? 10_000;
  const bodyRetentionMs = options.bodyRetentionMs;
  if (
    bodyRetentionMs !== undefined &&
    (!Number.isSafeInteger(bodyRetentionMs) || bodyRetentionMs < 0)
  ) {
    throw new Error('bodyRetentionMs must be a non-negative safe integer');
  }
  const bodyRetentionIntervalMs =
    options.bodyRetentionIntervalMs ?? DEFAULT_BODY_RETENTION_INTERVAL_MS;
  if (!Number.isSafeInteger(bodyRetentionIntervalMs) || bodyRetentionIntervalMs <= 0) {
    throw new Error('bodyRetentionIntervalMs must be a positive safe integer');
  }
  const maxConsecutiveStorageFailures = options.maxConsecutiveStorageFailures ?? 3;
  const startupBusyTimeoutMs = options.startupBusyTimeoutMs ?? 10_000;
  const prolongedLockErrorMs = options.prolongedLockErrorMs ?? 5_000;
  const hooks = options.hooks;
  const rpcExtensions = options.rpcExtensions ?? [];
  const BUILTIN_METHODS = new Set([
    'health',
    'hello',
    'submit',
    'command.result',
    'events.read',
    'query.item',
    'query.obligation',
    'query.state',
    'signal.ingest',
    'signal.get',
    'signal.body',
    'token.mintEphemeralLamb',
  ]);
  const extensionByMethod = new Map<string, DaemonRpcExtension>();
  for (const ext of rpcExtensions) {
    for (const m of ext.methods) {
      if (BUILTIN_METHODS.has(m)) {
        throw new Error(`RPC extension cannot override built-in method '${m}'`);
      }
      if (extensionByMethod.has(m)) {
        throw new Error(`Duplicate RPC extension registration for method '${m}'`);
      }
      extensionByMethod.set(m, ext);
    }
  }

  const ephemeralTokens = createEphemeralTokenRegistry();
  for (const reg of options.ephemeralTokens ?? []) {
    ephemeralTokens.register(reg);
  }

  const authenticateLive = (candidateToken: string): AuthenticatedPrincipal | null => {
    const eph = ephemeralTokens.authenticate(candidateToken, clock());
    if (eph !== null) {
      return eph;
    }
    return authenticateTokenEntry(dataDir, candidateToken);
  };

  const logger: JsonLogger = createStderrLogger({
    clock,
    getSecrets: () => [
      ...collectStoredSecretsForRedaction(dataDir),
      ...ephemeralTokens.getSecretsForRedaction(),
    ],
    ...(options.logSink !== undefined ? { sink: options.logSink } : {}),
  });

  ensureDir0700(dataDir);

  // Step 1: Acquire exclusive OS-backed writer lock (§3.1.1 & §3.2)
  const startedAt = clock();
  const writerLock: WriterLockHandle = await acquireWriterLock(dataDir, startedAt, {
    probeSocketAlive: () => probeUnixSocketAlive(sockPath),
  });

  const queueDir = join(dataDir, 'queue');
  const rejectedDir = join(queueDir, 'rejected');

  let store: EventStore | null = null;
  let bodiesStore: BodiesStore | null = null;
  let server: Server | null = null;
  let tickTimer: NodeJS.Timeout | undefined;
  let queueTimer: NodeJS.Timeout | undefined;
  let retentionTimer: NodeJS.Timeout | undefined;
  const activeSockets = new Set<Socket>();
  const activeLineChains = new Set<Promise<void>>();
  const eventWaiters = new Set<() => void>();
  const shutdownController = new AbortController();
  const externalSignal = options.signal;
  const onExternalAbort = (): void => {
    shutdownController.abort();
  };
  if (externalSignal !== undefined) {
    if (externalSignal.aborted) {
      shutdownController.abort();
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }
  const inFlightCommandBodyWaits = new Map<string, Promise<void>>();
  type BodiesCleanupSpec = {
    readonly redactedSignals: readonly string[];
    readonly deletedRevisions: readonly { readonly signalId: string; readonly rev: number }[];
    readonly maxExpiredBefore: number | null;
  };
  const failedCommandBodyCleanups = new Map<string, BodiesCleanupSpec>();
  const inFlightBackgroundBodyOps = new Set<Promise<void>>();

  const makeThrottledBodiesRetryLogger = (
    eventName: 'bodies_delete_busy_retry' | 'bodies_insert_busy_retry' | 'bodies_open_busy_retry',
    fields: Readonly<Record<string, unknown>>,
  ): BodiesBusyRetryCallback => {
    const startedMs = Date.now();
    let prolongedLogged = false;
    return (attempt: number, errorMessage: string): void => {
      if (attempt <= 5 || attempt % 30 === 0) {
        logger.warn(eventName, {
          ...fields,
          attempt,
          error: errorMessage,
        });
      }
      const elapsedMs = Date.now() - startedMs;
      if (!prolongedLogged && elapsedMs >= prolongedLockErrorMs) {
        prolongedLogged = true;
        logger.error('bodies_delete_reader_lock_prolonged', {
          ...fields,
          attempt,
          elapsedMs,
          error: errorMessage,
        });
      }
    };
  };

  let shuttingDown = false;
  let stopPromise: Promise<void> | null = null;

  try {
    ensureDir0700(queueDir);
    ensureDir0700(rejectedDir);

    for (const dEntry of readdirSync(dataDir, { withFileTypes: true })) {
      if (!dEntry.isFile()) {
        continue;
      }
      const tokenTmpMatch = /^\.tokens\.json\.tmp\.(\d+)\./.exec(dEntry.name);
      if (tokenTmpMatch !== null && !isProcessAlive(Number(tokenTmpMatch[1]))) {
        rmSync(join(dataDir, dEntry.name), { force: true });
      }
    }

    for (const qEntry of readdirSync(queueDir, { withFileTypes: true })) {
      if (qEntry.name === 'rejected') {
        continue;
      }
      const fullPath = join(queueDir, qEntry.name);
      if (qEntry.name.startsWith('.')) {
        rmSync(fullPath, { recursive: true, force: true });
        logger.warn('queue_temp_cleaned', { file: qEntry.name });
      } else if (qEntry.isSymbolicLink()) {
        moveQueueFileToRejected(fullPath, rejectedDir, true);
        logger.warn('queue_file_rejected', { file: qEntry.name, reason: 'symbolic_link' });
      }
    }
    // Step 1b: Clean stale socket after verifying nobody is listening (§3.2)
    let sockExists = false;
    try {
      lstatSync(sockPath);
      sockExists = true;
    } catch {
      sockExists = false;
    }
    if (sockExists) {
      const alive = await probeUnixSocketAlive(sockPath);
      if (alive) {
        throw new Error(`Socket '${sockPath}' is still accepting connections`);
      }
      unlinkSync(sockPath);
    }

    // Step 2: Open store and reconstruct state (§3.1.2 & §2.5)
    store = openStore({
      dataDir,
      now: clock,
      ...(hooks !== undefined ? { hooks } : {}),
    });

    const head = store.getHead();
    let seq = head.lastSeq;
    let lastStampedAt = head.lastAt;
    let state: State = initialState();
    let replayFromSeq = 0;
    let hadInvalidSnapshot = false;

    const existingSnapshot = store.readSnapshot();
    if (existingSnapshot !== undefined) {
      if (existingSnapshot.fingerprint !== EXPECTED_SNAPSHOT_FINGERPRINT) {
        logger.warn('snapshot_ignored', {
          reason: 'fingerprint_mismatch',
          expectedFingerprint: EXPECTED_SNAPSHOT_FINGERPRINT,
          foundFingerprint: existingSnapshot.fingerprint,
          snapshotSeq: existingSnapshot.seq,
        });
        hadInvalidSnapshot = true;
      } else if (existingSnapshot.seq < 0 || existingSnapshot.seq > head.lastSeq) {
        logger.warn('snapshot_ignored', {
          reason: 'seq_out_of_bounds',
          snapshotSeq: existingSnapshot.seq,
          ledgerSeq: head.lastSeq,
        });
        hadInvalidSnapshot = true;
      } else {
        let parsedSnapJson: unknown;
        let jsonOk = true;
        try {
          parsedSnapJson = JSON.parse(existingSnapshot.stateJson);
        } catch (err) {
          logger.warn('snapshot_ignored', {
            reason: 'invalid_json',
            error: err instanceof Error ? err.message : String(err),
            snapshotSeq: existingSnapshot.seq,
          });
          hadInvalidSnapshot = true;
          jsonOk = false;
        }
        if (jsonOk) {
          const parsedSnapState = StateSchema.safeParse(parsedSnapJson);
          if (!parsedSnapState.success) {
            logger.warn('snapshot_ignored', {
              reason: 'invalid_state_schema',
              snapshotSeq: existingSnapshot.seq,
            });
            hadInvalidSnapshot = true;
          } else {
            state = parsedSnapState.data;
            replayFromSeq = existingSnapshot.seq;
          }
        }
      }
    }

    let replayCursor = replayFromSeq;
    while (replayCursor < head.lastSeq) {
      const batch = store.readEventsAfter(replayCursor, 5000);
      if (batch.events.length === 0) {
        break;
      }
      for (const stored of batch.events) {
        const parsedKernelEvent = EventSchema.safeParse(stored.event);
        if (!parsedKernelEvent.success) {
          const msg = `Startup replay failed at seq ${String(stored.seq)}: event failed kernel schema`;
          logger.error('startup_replay_failed', { seq: stored.seq, reason: 'schema_invalid' });
          throw new Error(msg);
        }
        try {
          state = evolve(state, parsedKernelEvent.data);
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err);
          logger.error('startup_replay_failed', { seq: stored.seq, error: errMsg });
          throw new Error(`Startup replay failed at seq ${String(stored.seq)}: ${errMsg}`);
        }
        replayCursor = stored.seq;
      }
    }

    let eventsSinceSnapshot =
      existingSnapshot === undefined || hadInvalidSnapshot
        ? head.lastSeq
        : Math.max(0, head.lastSeq - existingSnapshot.seq);

    const persistSnapshot = (reason: string): void => {
      if (store === null) {
        return;
      }
      store.writeSnapshot({
        seq,
        fingerprint: EXPECTED_SNAPSHOT_FINGERPRINT,
        stateJson: JSON.stringify(state),
        createdAt: clock(),
      });
      eventsSinceSnapshot = 0;
      logger.info('snapshot_written', { seq, reason });
    };

    if (hadInvalidSnapshot) {
      persistSnapshot('repair_ignored_snapshot');
    }

    // Step 2b: Open bodies.db and clean orphan, redacted, or expired rows (Spec 003 v3 §3.2)
    bodiesStore = openBodiesStore(dataDir, true);
    if (bodiesStore.existsOnDisk()) {
      await bodiesStore.ensureInitialized({
        startupBusyTimeoutMs,
        signal: shutdownController.signal,
        onBusyRetry: makeThrottledBodiesRetryLogger('bodies_open_busy_retry', {
          phase: 'startup_open',
        }),
      });
      const metaRows = bodiesStore.listAllMeta();
      let orphanDeleted = 0;
      const redactedToDelete = new Set<string>();
      const expiredToDelete = new Set<string>();
      for (const row of metaRows) {
        const sig = getSignal(state, row.signalId);
        if (sig === undefined || row.rev < 1 || row.rev > sig.rev) {
          await bodiesStore.deleteRevision(
            row.signalId,
            row.rev,
            makeThrottledBodiesRetryLogger('bodies_delete_busy_retry', {
              phase: 'startup_orphan',
              signalId: row.signalId,
              rev: row.rev,
            }),
            shutdownController.signal,
          );
          orphanDeleted += 1;
        } else if (sig.redacted) {
          redactedToDelete.add(row.signalId);
        } else if (state.bodiesExpiredBefore !== null && sig.sentAt < state.bodiesExpiredBefore) {
          expiredToDelete.add(row.signalId);
        }
      }
      for (const sigId of redactedToDelete) {
        await bodiesStore.deleteSignal(
          sigId,
          makeThrottledBodiesRetryLogger('bodies_delete_busy_retry', {
            phase: 'startup_redacted',
            signalId: sigId,
          }),
          shutdownController.signal,
        );
      }
      for (const sigId of expiredToDelete) {
        await bodiesStore.deleteSignal(
          sigId,
          makeThrottledBodiesRetryLogger('bodies_delete_busy_retry', {
            phase: 'startup_expired',
            signalId: sigId,
          }),
          shutdownController.signal,
        );
      }
      if (orphanDeleted > 0) {
        logger.warn('bodies_orphan_cleaned', { count: orphanDeleted });
      }
      if (redactedToDelete.size > 0) {
        logger.warn('bodies_redacted_cleaned_on_startup', { count: redactedToDelete.size });
      }
      if (expiredToDelete.size > 0) {
        logger.warn('bodies_expired_cleaned_on_startup', { count: expiredToDelete.size });
      }
    }

    // Serialized command queue mutex (§3.3)
    let mutexChain: Promise<void> = Promise.resolve();
    const runExclusive = <T>(fn: () => Promise<T> | T): Promise<T> => {
      const next = mutexChain.then(fn, fn);
      mutexChain = next.then(
        () => undefined,
        () => undefined,
      );
      return next;
    };

    const wakeEventWaiters = (): void => {
      for (const wake of eventWaiters) {
        wake();
      }
      eventWaiters.clear();
    };

    let consecutiveStorageFailures = 0;
    let fatalScheduled = false;
    let tickCounter = 1;
    let expireCounter = 1;

    const triggerFatalExit = (code: number): void => {
      if (fatalScheduled) {
        return;
      }
      fatalScheduled = true;
      shuttingDown = true;
      logger.error('daemon_fatal_shutdown', {
        exitCode: code,
        consecutiveStorageFailures,
      });
      if (options.onFatalExit !== undefined) {
        options.onFatalExit(code);
      } else {
        process.exit(code);
      }
    };

    const handleFatalPostCommitEvolveError = (
      commandId: string,
      eventSeq: number,
      err: unknown,
    ): { readonly seq: number; readonly message: string } => {
      const msg = err instanceof Error ? err.message : String(err);
      logger.error('fatal_post_commit_evolve_failed', {
        seq: eventSeq,
        commandId,
        error: msg,
      });
      shuttingDown = true;
      for (const sock of activeSockets) {
        sock.destroy();
      }
      activeSockets.clear();
      if (tickTimer !== undefined) {
        clearInterval(tickTimer);
        tickTimer = undefined;
      }
      if (queueTimer !== undefined) {
        clearInterval(queueTimer);
        queueTimer = undefined;
      }
      if (retentionTimer !== undefined) {
        clearInterval(retentionTimer);
        retentionTimer = undefined;
      }
      if (server !== null) {
        try {
          server.close();
        } catch {
          // ignore close error
        }
        server = null;
      }
      if (bodiesStore !== null) {
        try {
          bodiesStore.close();
        } catch {
          // ignore close error
        }
        bodiesStore = null;
      }
      if (store !== null) {
        try {
          store.close();
        } catch {
          // ignore close error
        }
        store = null;
      }
      writerLock.release();
      triggerFatalExit(1);
      return { seq: eventSeq, message: msg };
    };

    const runBodiesCleanupTasks = async (spec: BodiesCleanupSpec): Promise<void> => {
      if (bodiesStore === null) {
        throw new Error('BodiesStore is closed');
      }
      const activeBodiesStore = bodiesStore;
      for (const sigId of spec.redactedSignals) {
        await activeBodiesStore.deleteSignal(
          sigId,
          makeThrottledBodiesRetryLogger('bodies_delete_busy_retry', {
            phase: 'redact',
            signalId: sigId,
          }),
          shutdownController.signal,
        );
      }
      for (const revSpec of spec.deletedRevisions) {
        await activeBodiesStore.deleteRevision(
          revSpec.signalId,
          revSpec.rev,
          makeThrottledBodiesRetryLogger('bodies_delete_busy_retry', {
            phase: 'rejected_command',
            signalId: revSpec.signalId,
            rev: revSpec.rev,
          }),
          shutdownController.signal,
        );
      }
      if (spec.maxExpiredBefore !== null) {
        await activeBodiesStore.deleteExpiredBefore(
          spec.maxExpiredBefore,
          makeThrottledBodiesRetryLogger('bodies_delete_busy_retry', {
            phase: 'expire_bodies',
            before: spec.maxExpiredBefore,
          }),
          shutdownController.signal,
        );
        for (const [oldCmdId, oldSpec] of failedCommandBodyCleanups.entries()) {
          if (
            oldSpec.redactedSignals.length === 0 &&
            oldSpec.deletedRevisions.length === 0 &&
            oldSpec.maxExpiredBefore !== null &&
            oldSpec.maxExpiredBefore <= spec.maxExpiredBefore
          ) {
            failedCommandBodyCleanups.delete(oldCmdId);
          }
        }
      }
    };

    const scheduleBodiesCleanupAfterCommittedEvents = (
      commandId: string,
      decisionEvents: readonly Event[],
      extraRedactedSignalId?: string,
      rejectedRevision?: { readonly signalId: string; readonly rev: number },
    ): Promise<void> | undefined => {
      if (bodiesStore === null) {
        return undefined;
      }
      const redactedSignals: string[] = [];
      let maxExpiredBefore: number | null = null;
      for (const ev of decisionEvents) {
        if (ev.type === 'signal.redacted') {
          redactedSignals.push(ev.payload.signalId);
        } else if (ev.type === 'signal.bodiesExpired') {
          maxExpiredBefore =
            maxExpiredBefore === null
              ? ev.payload.before
              : Math.max(maxExpiredBefore, ev.payload.before);
        }
      }
      if (
        extraRedactedSignalId !== undefined &&
        !redactedSignals.includes(extraRedactedSignalId)
      ) {
        redactedSignals.push(extraRedactedSignalId);
      }
      const deletedRevisions = rejectedRevision !== undefined ? [rejectedRevision] : [];
      if (
        redactedSignals.length === 0 &&
        deletedRevisions.length === 0 &&
        maxExpiredBefore === null
      ) {
        return undefined;
      }
      const spec: BodiesCleanupSpec = {
        redactedSignals,
        deletedRevisions,
        maxExpiredBefore,
      };
      hooks?.onAfterEventCommitBeforeBodyDelete?.();
      const cleanupPromise = runBodiesCleanupTasks(spec);

      inFlightCommandBodyWaits.set(commandId, cleanupPromise);
      const tracked = cleanupPromise
        .then(() => {
          failedCommandBodyCleanups.delete(commandId);
        })
        .catch((err: unknown) => {
          if (!(err instanceof BodiesStoreAbortError) && !shuttingDown) {
            failedCommandBodyCleanups.set(commandId, spec);
            logger.error('bodies_cleanup_failed', {
              commandId,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        })
        .finally(() => {
          if (inFlightCommandBodyWaits.get(commandId) === cleanupPromise) {
            inFlightCommandBodyWaits.delete(commandId);
          }
          inFlightBackgroundBodyOps.delete(tracked);
        });
      inFlightBackgroundBodyOps.add(tracked);
      return cleanupPromise;
    };

    const ensureCommandBodyCleanupConfirmed = async (
      commandId: string,
      initialWait?: Promise<void>,
    ): Promise<void> => {
      const activeWait = initialWait ?? inFlightCommandBodyWaits.get(commandId);
      if (activeWait !== undefined) {
        await activeWait;
      }
      const failedSpec = failedCommandBodyCleanups.get(commandId);
      if (failedSpec !== undefined) {
        await runBodiesCleanupTasks(failedSpec);
        failedCommandBodyCleanups.delete(commandId);
      }
    };

    const applyCommittedEvents = (
      storedRecord: StoredCommandRecord,
      decisionEvents: readonly Event[],
    ):
      | { readonly ok: true }
      | { readonly ok: false; readonly seq: number; readonly message: string } => {
      let nextState = state;
      for (let i = 0; i < decisionEvents.length; i += 1) {
        const ev = decisionEvents[i];
        if (ev === undefined) {
          continue;
        }
        const eventSeq = storedRecord.events[i]?.seq ?? seq + i + 1;
        try {
          hooks?.onBeforePostCommitEvolve?.(eventSeq);
          nextState = evolve(nextState, ev);
        } catch (err) {
          const info = handleFatalPostCommitEvolveError(storedRecord.id, eventSeq, err);
          return { ok: false, seq: info.seq, message: info.message };
        }
      }
      state = nextState;
      seq = storedRecord.lastSeq ?? seq;
      eventsSinceSnapshot += decisionEvents.length;
      if (decisionEvents.length > 0) {
        for (const ext of rpcExtensions) {
          try {
            ext.onCommittedEvents?.(decisionEvents, extensionCtx);
          } catch (err) {
            logger.error('rpc_extension_on_committed_failed', {
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }
        wakeEventWaiters();
      }
      return { ok: true };
    };

    const extensionCtx: DaemonExtensionContext = {
      dataDir,
      clock,
      logger,
      getState: () => state,
      getSeq: () => seq,
      getCommandRecord: (commandId: string) => store?.getCommand(commandId),
      readEventsAfter: (afterSeq: number, limit: number) => {
        if (store === null) {
          return { events: [], lastSeq: seq };
        }
        return store.readEventsAfter(afterSeq, limit);
      },
      getEphemeralPrincipalMeta: (principal: string) =>
        ephemeralTokens.getMetaByPrincipal(principal, clock()),
      readSignalBody: (signalId: string, rev?: number) => {
        const sig = getSignal(state, signalId);
        if (sig === undefined || !isSignalBodyAvailable(state, signalId)) {
          return undefined;
        }
        const targetRev = rev ?? sig.rev;
        if (targetRev < 1 || targetRev > sig.rev || bodiesStore === null) {
          return undefined;
        }
        const stored = bodiesStore.getBody(signalId, targetRev);
        if (stored !== undefined) {
          return { body: stored.body, rev: stored.rev };
        }
        if (targetRev === sig.rev && sig.bodyHash === EMPTY_BODY_SHA256) {
          return { body: '', rev: targetRev };
        }
        return undefined;
      },
      ingestSignalInternal: async (input) => {
        const actualBodyBuf = Buffer.from(input.body, 'utf8');
        const actualHash = sha256Hex(actualBodyBuf);
        const skeleton: SignalSkeleton = {
          ...input.skeleton,
          bodyHash: actualHash,
          bodyBytes: actualBodyBuf.byteLength,
        };
        const envelopeObj: SubmittedCommandEnvelope = {
          id: input.id,
          type: 'signal.record',
          actor: 'system',
          payload: { skeleton },
        };
        const rawBytes = Buffer.from(JSON.stringify(envelopeObj), 'utf8');
        const outcome = await runExclusive(async () => {
          const res = await executeAndPersistCommand({
            envelope: envelopeObj,
            rawCommandBytes: rawBytes,
            principal: input.principal,
            isInternalCall: true,
            ingestBody: {
              kind: 'record',
              signalId: skeleton.signalId,
              body: input.body,
              bodyHash: actualHash,
              sentAt: skeleton.sentAt,
            },
          });
          if (res.kind === 'ok' && res.newlyCommitted) {
            maybeWritePeriodicSnapshot();
          }
          return res;
        });
        if (outcome.kind === 'ok') {
          if (outcome.postCommitBodyWait !== undefined) {
            await outcome.postCommitBodyWait;
          }
          return outcome.result;
        }
        if (outcome.kind === 'rpc_error') {
          throw new Error(`Internal signal ingest RPC error (${outcome.code}): ${outcome.message}`);
        }
        if (outcome.kind === 'storage_error') {
          if (consecutiveStorageFailures >= maxConsecutiveStorageFailures) {
            triggerFatalExit(1);
          }
          throw new Error(`Internal signal ingest storage error: ${outcome.message}`);
        }
        throw new Error(`Internal signal ingest fatal evolve error: ${outcome.message}`);
      },
      submitInternal: async (input) => {
        const envelopeObj: SubmittedCommandEnvelope = {
          id: input.id,
          type: input.type,
          actor: input.actor,
          ...(input.expectedRev !== undefined ? { expectedRev: input.expectedRev } : {}),
          payload: input.payload,
        };
        const rawBytes = Buffer.from(JSON.stringify(envelopeObj), 'utf8');
        const outcome = await runExclusive(async () => {
          const res = await executeAndPersistCommand({
            envelope: envelopeObj,
            rawCommandBytes: rawBytes,
            principal: input.principal,
            isInternalCall: true,
          });
          if (res.kind === 'ok' && res.newlyCommitted) {
            maybeWritePeriodicSnapshot();
          }
          return res;
        });
        if (outcome.kind === 'ok') {
          if (outcome.postCommitBodyWait !== undefined) {
            await outcome.postCommitBodyWait;
          }
          return outcome.result;
        }
        if (outcome.kind === 'rpc_error') {
          throw new Error(`Internal submit RPC error (${outcome.code}): ${outcome.message}`);
        }
        if (outcome.kind === 'storage_error') {
          if (consecutiveStorageFailures >= maxConsecutiveStorageFailures) {
            triggerFatalExit(1);
          }
          throw new Error(`Internal submit storage error: ${outcome.message}`);
        }
        throw new Error(`Internal submit fatal evolve error: ${outcome.message}`);
      },
      submitBatchInternal: async (inputs, batchOptions) => {
        if (inputs.length === 0) {
          return { ok: true, committed: false, results: [] };
        }
        return runExclusive(() => {
          if (store === null) {
            throw new Error('Store is closed');
          }
          const envelopes: Array<{
            readonly input: DaemonBatchCommandInput;
            readonly envelope: SubmittedCommandEnvelope;
            readonly rawBytes: Buffer;
            readonly bodyHash: string;
          }> = inputs.map((item) => {
            const envelope: SubmittedCommandEnvelope = {
              id: item.id,
              type: item.type,
              actor: item.actor,
              ...(item.expectedRev !== undefined ? { expectedRev: item.expectedRev } : {}),
              payload: item.payload,
            };
            const rawBytes = Buffer.from(JSON.stringify(envelope), 'utf8');
            return {
              input: item,
              envelope,
              rawBytes,
              bodyHash: sha256Hex(rawBytes),
            };
          });

          // Check idempotent replay first across the whole batch
          const existingRecords = envelopes.map((e) => store?.getCommand(e.envelope.id));
          const existingCount = existingRecords.filter((r) => r !== undefined).length;
          if (existingCount === envelopes.length) {
            const results: SubmitResult[] = [];
            for (let i = 0; i < envelopes.length; i += 1) {
              const env = envelopes[i];
              const rec = existingRecords[i];
              if (env === undefined || rec === undefined) {
                throw new Error('Unexpected missing replay record');
              }
              if (rec.bodyHash !== env.bodyHash) {
                return {
                  ok: false,
                  committed: false,
                  reason: `duplicate_id_mismatch: '${env.envelope.id}'`,
                  results: [],
                };
              }
              results.push(storedCommandToSubmitResult(rec));
            }
            const allAccepted = results.every((r) => r.outcome === 'accepted');
            if (!allAccepted) {
              return {
                ok: false,
                committed: false,
                reason: 'batch_replayed_rejected',
                results,
              };
            }
            return { ok: true, committed: false, results };
          }
          if (existingCount > 0) {
            return {
              ok: false,
              committed: false,
              reason: 'partial_batch_id_conflict',
              results: [],
            };
          }

          // Dry-run decide + evolve on draft state before touching ledger.db!
          const at = Math.max(clock(), lastStampedAt);
          let draftState: State = state;
          const draftResults: SubmitResult[] = [];
          const draftEventsPerCommand: Array<readonly Event[]> = [];
          const appendInputs: AppendCommandInput[] = [];

          for (const env of envelopes) {
            if (!isActorAuthorizedForPrincipal(env.input.principal, env.envelope.actor)) {
              return {
                ok: false,
                committed: false,
                reason: `forbidden_actor: '${env.input.principal}' cannot act as '${env.envelope.actor}'`,
                results: draftResults,
              };
            }
            if (
              !isCommandAuthorizedForPrincipal(
                env.input.principal,
                env.envelope.type,
                undefined,
                true,
              )
            ) {
              return {
                ok: false,
                committed: false,
                reason: `forbidden_command: '${env.input.principal}' cannot submit '${env.envelope.type}'`,
                results: draftResults,
              };
            }
            const candidate: Record<string, unknown> = {
              id: env.envelope.id,
              type: env.envelope.type,
              actor: env.envelope.actor,
              at,
              payload: env.envelope.payload,
            };
            if (
              Object.hasOwn(env.envelope, 'expectedRev') &&
              env.envelope.expectedRev !== undefined
            ) {
              candidate.expectedRev = env.envelope.expectedRev;
            }
            const parsedCmd = CommandSchema.safeParse(candidate);
            if (!parsedCmd.success) {
              draftResults.push({
                outcome: 'rejected',
                rejection: {
                  code: 'invalid_payload',
                  message: 'Command failed schema validation',
                  details: { issues: parsedCmd.error.issues },
                },
                at,
              });
              return {
                ok: false,
                committed: false,
                reason: `invalid_payload: ${parsedCmd.error.issues[0]?.message ?? 'invalid'}`,
                results: draftResults,
              };
            }
            const decision = decide(draftState, parsedCmd.data);
            if (!decision.ok) {
              draftResults.push({
                outcome: 'rejected',
                rejection: decision.rejection,
                at,
              });
              return {
                ok: false,
                committed: false,
                reason: `${decision.rejection.code}: ${decision.rejection.message}`,
                results: draftResults,
              };
            }
            for (const ev of decision.events) {
              draftState = evolve(draftState, ev);
            }
            draftEventsPerCommand.push(decision.events);
            draftResults.push({
              outcome: 'accepted',
              events: decision.events.map((e) => ProtocolEventSchema.parse(e)),
              at,
            });
            appendInputs.push({
              outcome: 'accepted',
              id: env.envelope.id,
              bodyBytes: env.rawBytes,
              bodyHash: env.bodyHash,
              principal: env.input.principal,
              at,
              events: decision.events.map(toStoredEnvelope),
            });
          }

          if (batchOptions?.verifyBatch !== undefined) {
            const check = batchOptions.verifyBatch(draftState, draftEventsPerCommand);
            if (!check.ok) {
              return {
                ok: false,
                committed: false,
                reason: check.reason,
                results: draftResults,
              };
            }
          }

          // Commit ALL commands in ONE SQLite transaction (zero orphan grants on crash or reject!)
          const storedRecords = store.appendCommandBatch(appendInputs);
          consecutiveStorageFailures = 0;
          lastStampedAt = Math.max(lastStampedAt, at);

          const finalResults: SubmitResult[] = [];
          for (let i = 0; i < storedRecords.length; i += 1) {
            const rec = storedRecords[i];
            const evs = draftEventsPerCommand[i];
            if (rec === undefined || evs === undefined) {
              continue;
            }
            const evolved = applyCommittedEvents(rec, evs);
            if (!evolved.ok) {
              throw new Error(`Internal batch fatal evolve error: ${evolved.message}`);
            }
            finalResults.push(storedCommandToSubmitResult(rec));
          }
          maybeWritePeriodicSnapshot();
          return { ok: true, committed: true, results: finalResults };
        });
      },
    };

    const executeAndPersistCommand = async (input: {
      readonly envelope: SubmittedCommandEnvelope;
      readonly rawCommandBytes: Uint8Array;
      readonly principal: string;
      readonly capabilities?: readonly string[];
      readonly isInternalCall?: boolean;
      readonly queuedAt?: number;
      readonly ingestBody?: IngestBodyContext;
    }): Promise<CommandPipelineOutcome> => {
      if (store === null) {
        return { kind: 'storage_error', message: 'Store is closed' };
      }

      if (!isActorAuthorizedForPrincipal(input.principal, input.envelope.actor)) {
        return {
          kind: 'rpc_error',
          code: 'forbidden_actor',
          message: `Principal '${input.principal}' cannot act as '${input.envelope.actor}'`,
        };
      }

      if (
        !isCommandAuthorizedForPrincipal(
          input.principal,
          input.envelope.type,
          input.capabilities,
          input.isInternalCall === true,
        )
      ) {
        return {
          kind: 'rpc_error',
          code: 'forbidden_method',
          message: `Principal '${input.principal}' is not permitted to submit command '${input.envelope.type}'`,
        };
      }

      const payloadAuth = validateCommandPayloadForPrincipal(
        input.principal,
        input.envelope.type,
        input.envelope.payload,
        state,
        input.isInternalCall === true,
      );
      if (!payloadAuth.ok) {
        return {
          kind: 'rpc_error',
          code: 'forbidden_method',
          message: payloadAuth.reason,
        };
      }

      const bodyHash = sha256Hex(input.rawCommandBytes);
      let existing: StoredCommandRecord | undefined;
      try {
        existing = store.getCommand(input.envelope.id);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        consecutiveStorageFailures += 1;
        logger.error('storage_read_failed', {
          commandId: input.envelope.id,
          failures: consecutiveStorageFailures,
          error: msg,
        });
        return { kind: 'storage_error', message: msg };
      }

      if (existing !== undefined) {
        if (existing.bodyHash !== bodyHash) {
          return {
            kind: 'rpc_error',
            code: 'duplicate_id_mismatch',
            message: `Command id '${input.envelope.id}' already exists with different payload bytes`,
          };
        }
        return {
          kind: 'ok',
          result: storedCommandToSubmitResult(existing),
          newlyCommitted: false,
        };
      }

      const at = Math.max(clock(), lastStampedAt);

      let wroteSignalRev: { readonly signalId: string; readonly rev: number } | null = null;
      if (input.ingestBody !== undefined) {
        if (bodiesStore === null) {
          return { kind: 'storage_error', message: 'Bodies store is closed' };
        }
        const { ingestBody } = input;
        const existingSig = getSignal(state, ingestBody.signalId);
        try {
          if (ingestBody.kind === 'record') {
            if (
              existingSig === undefined &&
              ingestBody.sentAt !== undefined &&
              Number.isSafeInteger(ingestBody.sentAt) &&
              ingestBody.sentAt >= 0
            ) {
              await bodiesStore.insertBody(
                {
                  signalId: ingestBody.signalId,
                  rev: 1,
                  body: ingestBody.body,
                  storedAt: at,
                  sentAt: ingestBody.sentAt,
                },
                makeThrottledBodiesRetryLogger('bodies_insert_busy_retry', {
                  signalId: ingestBody.signalId,
                  rev: 1,
                }),
                shutdownController.signal,
              );
              wroteSignalRev = { signalId: ingestBody.signalId, rev: 1 };
            }
          } else if (existingSig !== undefined && !existingSig.redacted) {
            const nextRev = existingSig.rev + 1;
            await bodiesStore.insertBody(
              {
                signalId: ingestBody.signalId,
                rev: nextRev,
                body: ingestBody.body,
                storedAt: at,
                sentAt: existingSig.sentAt,
              },
              makeThrottledBodiesRetryLogger('bodies_insert_busy_retry', {
                signalId: ingestBody.signalId,
                rev: nextRev,
              }),
              shutdownController.signal,
            );
            wroteSignalRev = { signalId: ingestBody.signalId, rev: nextRev };
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          consecutiveStorageFailures += 1;
          logger.error('bodies_write_failed', {
            commandId: input.envelope.id,
            failures: consecutiveStorageFailures,
            error: msg,
          });
          return { kind: 'storage_error', message: msg };
        }

        if (wroteSignalRev !== null) {
          hooks?.onAfterBodyWriteBeforeCommit?.();
        }
      }

      const candidate: Record<string, unknown> = {
        id: input.envelope.id,
        type: input.envelope.type,
        actor: input.envelope.actor,
        at,
        payload: input.envelope.payload,
      };
      if (
        Object.hasOwn(input.envelope, 'expectedRev') &&
        input.envelope.expectedRev !== undefined
      ) {
        candidate.expectedRev = input.envelope.expectedRev;
      }

      const parsedCmd = CommandSchema.safeParse(candidate);
      let decisionOk: boolean;
      let decisionEvents: readonly Event[] = [];
      let decisionRejection: Rejection | undefined;

      if (!parsedCmd.success) {
        decisionOk = false;
        decisionRejection = {
          code: 'invalid_payload',
          message: 'Command failed schema validation',
          details: { issues: parsedCmd.error.issues },
        };
      } else {
        const decision = decide(state, parsedCmd.data);
        if (decision.ok) {
          decisionOk = true;
          decisionEvents = decision.events;
        } else {
          decisionOk = false;
          decisionRejection = decision.rejection;
        }
      }

      let storedRecord: StoredCommandRecord;
      try {
        if (decisionOk) {
          storedRecord = store.appendCommand({
            outcome: 'accepted',
            id: input.envelope.id,
            bodyBytes: input.rawCommandBytes,
            bodyHash,
            principal: input.principal,
            at,
            ...(input.queuedAt !== undefined ? { queuedAt: input.queuedAt } : {}),
            events: decisionEvents.map(toStoredEnvelope),
          });
        } else {
          const rej = decisionRejection ?? {
            code: 'invalid_payload',
            message: 'Command rejected',
          };
          storedRecord = store.appendCommand({
            outcome: 'rejected',
            id: input.envelope.id,
            bodyBytes: input.rawCommandBytes,
            bodyHash,
            principal: input.principal,
            at,
            ...(input.queuedAt !== undefined ? { queuedAt: input.queuedAt } : {}),
            rejection: rej,
          });
        }
      } catch (err) {
        if (wroteSignalRev !== null && bodiesStore !== null) {
          try {
            await bodiesStore.deleteRevision(wroteSignalRev.signalId, wroteSignalRev.rev);
          } catch {
            // ignore rollback error; orphan cleanup on restart also handles it
          }
        }
        const msg = err instanceof Error ? err.message : String(err);
        consecutiveStorageFailures += 1;
        logger.error('storage_append_failed', {
          commandId: input.envelope.id,
          failures: consecutiveStorageFailures,
          error: msg,
        });
        return { kind: 'storage_error', message: msg };
      }

      consecutiveStorageFailures = 0;
      lastStampedAt = Math.max(lastStampedAt, at);
      let postCommitBodyWait: Promise<void> | undefined;
      if (decisionOk) {
        const evolved = applyCommittedEvents(storedRecord, decisionEvents);
        if (!evolved.ok) {
          return {
            kind: 'fatal_evolve_error',
            seq: evolved.seq,
            message: evolved.message,
          };
        }
        const extraUnavailableSignalId =
          wroteSignalRev !== null && !isSignalBodyAvailable(state, wroteSignalRev.signalId)
            ? wroteSignalRev.signalId
            : undefined;
        postCommitBodyWait = scheduleBodiesCleanupAfterCommittedEvents(
          storedRecord.id,
          decisionEvents,
          extraUnavailableSignalId,
        );
      } else if (wroteSignalRev !== null) {
        postCommitBodyWait = scheduleBodiesCleanupAfterCommittedEvents(
          storedRecord.id,
          [],
          undefined,
          wroteSignalRev,
        );
      }

      return {
        kind: 'ok',
        result: storedCommandToSubmitResult(storedRecord),
        newlyCommitted: true,
        ...(postCommitBodyWait !== undefined ? { postCommitBodyWait } : {}),
      };
    };

    const maybeWritePeriodicSnapshot = (): void => {
      if (snapshotEveryEvents > 0 && eventsSinceSnapshot >= snapshotEveryEvents) {
        try {
          persistSnapshot('periodic_threshold');
        } catch (err) {
          logger.error('snapshot_write_failed', {
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    };

    const countQueueFiles = (): number => {
      if (!existsSync(queueDir)) {
        return 0;
      }
      let count = 0;
      for (const entry of readdirSync(queueDir, { withFileTypes: true })) {
        if (entry.isFile() && !entry.name.startsWith('.') && entry.name.endsWith('.json')) {
          count += 1;
        }
      }
      return count;
    };

    const drainQueue = async (): Promise<void> => {
      if (store === null || shuttingDown) {
        return;
      }
      const tokens = [...readTokens(dataDir), ...ephemeralTokens.listActiveTokenEntries(clock())];
      const entries = readdirSync(queueDir, { withFileTypes: true });
      const validEntries: ParsedQueueEntry[] = [];

      for (const entry of entries) {
        if (entry.name === 'rejected' || entry.name.startsWith('.')) {
          continue;
        }
        const filePath = join(queueDir, entry.name);
        if (entry.isSymbolicLink()) {
          moveQueueFileToRejected(filePath, rejectedDir, true);
          logger.warn('queue_file_rejected', { file: entry.name, reason: 'symbolic_link' });
          continue;
        }
        if (!entry.isFile()) {
          continue;
        }
        if (!entry.name.endsWith('.json')) {
          moveQueueFileToRejected(filePath, rejectedDir);
          logger.warn('queue_file_rejected', { file: entry.name, reason: 'unexpected_extension' });
          continue;
        }

        let rawFileJson: unknown;
        try {
          rawFileJson = JSON.parse(readFileSync(filePath, 'utf8'));
        } catch {
          moveQueueFileToRejected(filePath, rejectedDir);
          logger.warn('queue_file_rejected', { file: entry.name, reason: 'invalid_json' });
          continue;
        }

        const parsedQueueFile = QueueFileSchema.safeParse(rawFileJson);
        if (!parsedQueueFile.success) {
          moveQueueFileToRejected(filePath, rejectedDir);
          logger.warn('queue_file_rejected', { file: entry.name, reason: 'invalid_queue_schema' });
          continue;
        }

        const matchedEntry = verifyQueueHmacEntryWithTokens(parsedQueueFile.data, tokens);
        if (matchedEntry === null || isReservedInternalPrincipal(matchedEntry.principal)) {
          moveQueueFileToRejected(filePath, rejectedDir);
          logger.warn('queue_hmac_invalid', { file: entry.name });
          continue;
        }

        if (hasDuplicateJsonKeys(parsedQueueFile.data.command)) {
          moveQueueFileToRejected(filePath, rejectedDir);
          logger.warn('queue_file_rejected', { file: entry.name, reason: 'duplicate_json_keys' });
          continue;
        }

        let parsedCmdJson: unknown;
        try {
          parsedCmdJson = JSON.parse(parsedQueueFile.data.command);
        } catch {
          moveQueueFileToRejected(filePath, rejectedDir);
          logger.warn('queue_file_rejected', { file: entry.name, reason: 'invalid_command_json' });
          continue;
        }

        const parsedEnv = SubmittedCommandEnvelopeSchema.safeParse(parsedCmdJson);
        if (!parsedEnv.success) {
          moveQueueFileToRejected(filePath, rejectedDir);
          logger.warn('queue_file_rejected', {
            file: entry.name,
            reason: 'invalid_command_envelope',
          });
          continue;
        }
        if (isDirectSignalBodyCommand(parsedEnv.data.type)) {
          moveQueueFileToRejected(filePath, rejectedDir);
          logger.warn('queue_file_rejected', {
            file: entry.name,
            reason: 'signal_ingest_required',
          });
          continue;
        }

        validEntries.push({
          filePath,
          fileName: entry.name,
          commandId: parsedEnv.data.id,
          rawCommandText: parsedQueueFile.data.command,
          queuedAt: parsedQueueFile.data.queuedAt,
          principal: matchedEntry.principal,
          ...(matchedEntry.capabilities !== undefined
            ? { capabilities: matchedEntry.capabilities }
            : {}),
          envelope: parsedEnv.data,
        });
      }

      validEntries.sort((a, b) => {
        if (a.queuedAt !== b.queuedAt) {
          return a.queuedAt - b.queuedAt;
        }
        return compareCodePoints(a.commandId, b.commandId);
      });

      for (const item of validEntries) {
        if (shuttingDown) {
          break;
        }
        const rawBytes = Buffer.from(item.rawCommandText, 'utf8');
        const outcome = await executeAndPersistCommand({
          envelope: item.envelope,
          rawCommandBytes: rawBytes,
          principal: item.principal,
          ...(item.capabilities !== undefined ? { capabilities: item.capabilities } : {}),
          queuedAt: item.queuedAt,
        });

        if (outcome.kind === 'storage_error') {
          if (consecutiveStorageFailures >= maxConsecutiveStorageFailures) {
            triggerFatalExit(1);
          }
          break;
        }

        if (outcome.kind === 'fatal_evolve_error') {
          break;
        }

        if (outcome.kind === 'rpc_error') {
          moveQueueFileToRejected(item.filePath, rejectedDir);
          logger.warn('queue_command_rejected', {
            file: item.fileName,
            commandId: item.commandId,
            code: outcome.code,
          });
          continue;
        }

        hooks?.onAfterCommitBeforeQueueUnlink?.();
        unlinkSync(item.filePath);
        if (outcome.newlyCommitted) {
          maybeWritePeriodicSnapshot();
        }
      }
    };

    const runDaemonTickSync = (): void => {
      if (store === null || shuttingDown || state.policy === null) {
        return;
      }

      const tickAt = Math.max(clock(), lastStampedAt);
      let tickId = `daemon:tick:${String(tickAt)}:${String(tickCounter)}`;
      while (store.getCommand(tickId) !== undefined) {
        tickCounter += 1;
        tickId = `daemon:tick:${String(tickAt)}:${String(tickCounter)}`;
      }

      const tickCmdCandidate = {
        id: tickId,
        type: 'clock.tick',
        actor: 'system',
        at: tickAt,
        payload: {},
      };
      const parsedTickCmd = CommandSchema.parse(tickCmdCandidate);
      const decision = decide(state, parsedTickCmd);
      if (!decision.ok) {
        logger.warn('daemon_tick_rejected', {
          code: decision.rejection.code,
          message: decision.rejection.message,
        });
        return;
      }

      const hasDomainEvents = decision.events.some((ev) => ev.type !== 'clock.ticked');
      if (!hasDomainEvents) {
        return;
      }

      tickCounter += 1;
      const bodyBytes = Buffer.from(JSON.stringify(tickCmdCandidate), 'utf8');
      const bodyHash = sha256Hex(bodyBytes);

      let storedRecord: StoredCommandRecord;
      try {
        storedRecord = store.appendCommand({
          outcome: 'accepted',
          id: tickId,
          bodyBytes,
          bodyHash,
          principal: 'daemon',
          at: tickAt,
          events: decision.events.map(toStoredEnvelope),
        });
      } catch (err) {
        consecutiveStorageFailures += 1;
        logger.error('daemon_tick_storage_failed', {
          failures: consecutiveStorageFailures,
          error: err instanceof Error ? err.message : String(err),
        });
        if (consecutiveStorageFailures >= maxConsecutiveStorageFailures) {
          triggerFatalExit(1);
        }
        return;
      }

      consecutiveStorageFailures = 0;
      lastStampedAt = Math.max(lastStampedAt, tickAt);
      const evolved = applyCommittedEvents(storedRecord, decision.events);
      if (!evolved.ok) {
        return;
      }
      maybeWritePeriodicSnapshot();
    };

    const runBodyRetention = async (waitForCleanup: boolean): Promise<void> => {
      if (store === null || bodiesStore === null || shuttingDown || bodyRetentionMs === undefined) {
        return;
      }
      const before = clock() - bodyRetentionMs;
      if (before < 0) {
        return;
      }
      if (state.bodiesExpiredBefore !== null && before <= state.bodiesExpiredBefore) {
        return;
      }

      const expireAt = Math.max(clock(), lastStampedAt);
      let expireId = `daemon:expire-bodies:${String(expireAt)}:${String(expireCounter)}`;
      while (store.getCommand(expireId) !== undefined) {
        expireCounter += 1;
        expireId = `daemon:expire-bodies:${String(expireAt)}:${String(expireCounter)}`;
      }

      const expireCmdCandidate = {
        id: expireId,
        type: 'signal.expireBodies',
        actor: 'system',
        at: expireAt,
        payload: { before },
      };
      const parsedCmd = CommandSchema.parse(expireCmdCandidate);
      const decision = decide(state, parsedCmd);
      if (!decision.ok || decision.events.length === 0) {
        return;
      }

      expireCounter += 1;
      const bodyBytes = Buffer.from(JSON.stringify(expireCmdCandidate), 'utf8');
      const bodyHash = sha256Hex(bodyBytes);

      let storedRecord: StoredCommandRecord;
      try {
        storedRecord = store.appendCommand({
          outcome: 'accepted',
          id: expireId,
          bodyBytes,
          bodyHash,
          principal: 'daemon',
          at: expireAt,
          events: decision.events.map(toStoredEnvelope),
        });
      } catch (err) {
        consecutiveStorageFailures += 1;
        logger.error('daemon_retention_storage_failed', {
          failures: consecutiveStorageFailures,
          error: err instanceof Error ? err.message : String(err),
        });
        if (consecutiveStorageFailures >= maxConsecutiveStorageFailures) {
          triggerFatalExit(1);
        }
        return;
      }

      consecutiveStorageFailures = 0;
      lastStampedAt = Math.max(lastStampedAt, expireAt);
      const evolved = applyCommittedEvents(storedRecord, decision.events);
      if (!evolved.ok) {
        return;
      }
      const cleanupWait = scheduleBodiesCleanupAfterCommittedEvents(
        storedRecord.id,
        decision.events,
      );
      if (waitForCleanup && cleanupWait !== undefined) {
        await cleanupWait;
      }
      maybeWritePeriodicSnapshot();
    };

    // Step 3: Drain queue on startup (§3.1.3)
    await drainQueue();

    // Step 4: Run startup clock.tick and body retention (§3.1.4 & Spec 003 §3.3)
    runDaemonTickSync();
    await runBodyRetention(true);

    // Step 5: Listen on Unix domain socket (§3.1.5 & §4)
    const sendResponse = (
      socket: Socket,
      id: string,
      payload:
        | { readonly ok: true; readonly result: unknown }
        | { readonly ok: false; readonly code: IpcErrorCode; readonly message: string },
    ): void => {
      if (socket.destroyed || socket.writableEnded) {
        return;
      }
      const line = payload.ok
        ? JSON.stringify({ id, ok: true, result: payload.result })
        : JSON.stringify({ id, ok: false, error: { code: payload.code, message: payload.message } });
      socket.write(`${line}\n`);
    };

    const waitForEventsOrTimeout = (waitMs: number): Promise<void> => {
      return new Promise((resolveWait) => {
        let settled = false;
        const finish = (): void => {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            eventWaiters.delete(onEvent);
            resolveWait();
          }
        };
        const onEvent = (): void => {
          finish();
        };
        const timer = setTimeout(finish, waitMs);
        eventWaiters.add(onEvent);
      });
    };

    const runExclusiveCommandAndReply = async (
      socket: Socket,
      reqId: string,
      input: {
        readonly envelope: SubmittedCommandEnvelope;
        readonly rawCommandBytes: Uint8Array;
        readonly principal: string;
        readonly capabilities?: readonly string[];
        readonly ingestBody?: IngestBodyContext;
      },
    ): Promise<void> => {
      const outcome = await runExclusive(async () => {
        if (shuttingDown) {
          return {
            kind: 'rpc_error' as const,
            code: 'shutting_down' as const,
            message: 'Daemon is shutting down',
          };
        }
        const res = await executeAndPersistCommand(input);
        if (res.kind === 'ok' && res.newlyCommitted) {
          maybeWritePeriodicSnapshot();
        }
        return res;
      });

      if (outcome.kind === 'ok') {
        try {
          await ensureCommandBodyCleanupConfirmed(input.envelope.id, outcome.postCommitBodyWait);
        } catch (err) {
          if (err instanceof BodiesStoreAbortError || shuttingDown) {
            sendResponse(socket, reqId, {
              ok: false,
              code: 'shutting_down',
              message: 'Daemon is shutting down',
            });
            return;
          }
          sendResponse(socket, reqId, {
            ok: false,
            code: 'internal',
            message: 'Internal storage error',
          });
          return;
        }
        hooks?.onAfterCommitBeforeReply?.();
        sendResponse(socket, reqId, { ok: true, result: outcome.result });
      } else if (outcome.kind === 'rpc_error') {
        sendResponse(socket, reqId, {
          ok: false,
          code: outcome.code,
          message: outcome.message,
        });
      } else if (outcome.kind === 'fatal_evolve_error') {
        return;
      } else {
        sendResponse(socket, reqId, {
          ok: false,
          code: 'internal',
          message: 'Internal storage error',
        });
        if (consecutiveStorageFailures >= maxConsecutiveStorageFailures) {
          triggerFatalExit(1);
        }
      }
    };

    const handleLine = async (
      socket: Socket,
      connState: ConnectionState,
      line: string,
    ): Promise<void> => {
      let rawJson: unknown;
      try {
        rawJson = JSON.parse(line);
      } catch {
        sendResponse(socket, 'unknown', {
          ok: false,
          code: 'bad_request',
          message: 'Request line must be valid JSON',
        });
        return;
      }

      const fallbackId =
        rawJson !== null &&
        typeof rawJson === 'object' &&
        'id' in rawJson &&
        typeof rawJson.id === 'string' &&
        rawJson.id.trim().length > 0
          ? rawJson.id
          : 'unknown';

      if (hasDuplicateJsonKeys(line)) {
        sendResponse(socket, fallbackId, {
          ok: false,
          code: 'bad_request',
          message: 'Duplicate JSON object keys are not allowed',
        });
        return;
      }

      if (
        rawJson === null ||
        typeof rawJson !== 'object' ||
        Array.isArray(rawJson) ||
        !('id' in rawJson) ||
        typeof rawJson.id !== 'string' ||
        rawJson.id.trim().length === 0 ||
        !('method' in rawJson) ||
        typeof rawJson.method !== 'string' ||
        !('params' in rawJson) ||
        rawJson.params === null ||
        typeof rawJson.params !== 'object' ||
        Array.isArray(rawJson.params)
      ) {
        sendResponse(socket, fallbackId, {
          ok: false,
          code: 'bad_request',
          message: 'Request must include id, method, and params object',
        });
        return;
      }

      const reqId = rawJson.id;
      const method = rawJson.method;
      const rawParams = rawJson.params;

      for (const key of Object.keys(rawJson)) {
        if (key !== 'id' && key !== 'method' && key !== 'params') {
          sendResponse(socket, reqId, {
            ok: false,
            code: 'bad_request',
            message: `Unexpected key '${key}' in request`,
          });
          return;
        }
      }

      if (shuttingDown) {
        sendResponse(socket, reqId, {
          ok: false,
          code: 'shutting_down',
          message: 'Daemon is shutting down',
        });
        return;
      }

      if (method === 'health') {
        const parsedHealth = HealthParamsSchema.safeParse(rawParams);
        if (!parsedHealth.success) {
          sendResponse(socket, reqId, {
            ok: false,
            code: 'bad_request',
            message: 'Invalid params for health',
          });
          return;
        }
        const currentStore = store;
        const headNow = currentStore !== null ? currentStore.getHead() : { commandCount: 0 };
        sendResponse(socket, reqId, {
          ok: true,
          result: {
            seq,
            lastAt: seq === 0 && headNow.commandCount === 0 ? null : lastStampedAt,
            uptimeMs: Math.max(0, clock() - startedAt),
            queueDepth: countQueueFiles(),
          },
        });
        return;
      }

      if (method === 'hello') {
        const parsedHello = HelloParamsSchema.safeParse(rawParams);
        if (!parsedHello.success) {
          sendResponse(socket, reqId, {
            ok: false,
            code: 'bad_request',
            message: 'Invalid params for hello',
          });
          return;
        }
        if (connState.authenticatedToken !== null) {
          sendResponse(socket, reqId, {
            ok: false,
            code: 'bad_request',
            message: 'Connection is already authenticated',
          });
          return;
        }
        const authEntry = authenticateLive(parsedHello.data.token);
        if (authEntry === null) {
          sendResponse(socket, reqId, {
            ok: false,
            code: 'unauthenticated',
            message: 'Invalid credential',
          });
          return;
        }
        connState.authenticatedToken = parsedHello.data.token;
        sendResponse(socket, reqId, {
          ok: true,
          result: { principal: authEntry.principal },
        });
        return;
      }

      if (connState.authenticatedToken === null) {
        sendResponse(socket, reqId, {
          ok: false,
          code: 'unauthenticated',
          message: 'Must authenticate with hello before calling this method',
        });
        return;
      }

      const liveAuth = authenticateLive(connState.authenticatedToken);
      if (liveAuth === null) {
        connState.authenticatedToken = null;
        sendResponse(socket, reqId, {
          ok: false,
          code: 'unauthenticated',
          message: 'Credential has been revoked or removed',
        });
        return;
      }
      const livePrincipal = liveAuth.principal;
      const liveCapabilities = liveAuth.capabilities;

      if (!isMethodAuthorizedForPrincipal(livePrincipal, method, liveCapabilities)) {
        sendResponse(socket, reqId, {
          ok: false,
          code: 'forbidden_method',
          message: `Principal '${livePrincipal}' is not permitted to invoke method '${method}'`,
        });
        return;
      }

      switch (method) {
        case 'submit': {
          for (const key of Object.keys(rawParams)) {
            if (key !== 'command') {
              sendResponse(socket, reqId, {
                ok: false,
                code: 'bad_request',
                message: `Unexpected key '${key}' in submit params`,
              });
              return;
            }
          }
          const slice = extractRawCommandSlice(line);
          if (!slice.ok) {
            sendResponse(socket, reqId, {
              ok: false,
              code: 'bad_request',
              message: slice.reason,
            });
            return;
          }
          const rawCmdValue = 'command' in rawParams ? rawParams.command : undefined;
          const parsedEnvelope = SubmittedCommandEnvelopeSchema.safeParse(rawCmdValue);
          if (!parsedEnvelope.success) {
            sendResponse(socket, reqId, {
              ok: false,
              code: 'bad_request',
              message:
                parsedEnvelope.error.issues[0]?.message ?? 'Invalid command envelope',
            });
            return;
          }
          if (isDirectSignalBodyCommand(parsedEnvelope.data.type)) {
            sendResponse(socket, reqId, {
              ok: false,
              code: 'bad_request',
              message: `Command '${parsedEnvelope.data.type}' must use signal.ingest`,
            });
            return;
          }

          const rawBytes = Buffer.from(slice.rawCommandText, 'utf8');
          await runExclusiveCommandAndReply(socket, reqId, {
            envelope: parsedEnvelope.data,
            rawCommandBytes: rawBytes,
            principal: livePrincipal,
            ...(liveCapabilities !== undefined ? { capabilities: liveCapabilities } : {}),
          });
          return;
        }

        case 'command.result': {
          const parsed = CommandResultParamsSchema.safeParse(rawParams);
          if (!parsed.success) {
            sendResponse(socket, reqId, {
              ok: false,
              code: 'bad_request',
              message: 'Invalid params for command.result',
            });
            return;
          }
          const currentStore = store;
          if (currentStore === null) {
            sendResponse(socket, reqId, {
              ok: false,
              code: 'shutting_down',
              message: 'Daemon is shutting down',
            });
            return;
          }
          const rec = currentStore.getCommand(parsed.data.id);
          if (rec === undefined) {
            sendResponse(socket, reqId, {
              ok: false,
              code: 'not_found',
              message: `Command '${parsed.data.id}' not found`,
            });
            return;
          }
          try {
            await ensureCommandBodyCleanupConfirmed(parsed.data.id);
          } catch (err) {
            if (err instanceof BodiesStoreAbortError || shuttingDown) {
              sendResponse(socket, reqId, {
                ok: false,
                code: 'shutting_down',
                message: 'Daemon is shutting down',
              });
              return;
            }
            sendResponse(socket, reqId, {
              ok: false,
              code: 'internal',
              message: 'Internal storage error',
            });
            return;
          }
          sendResponse(socket, reqId, {
            ok: true,
            result: storedCommandToSubmitResult(rec),
          });
          return;
        }

        case 'events.read': {
          const parsed = EventsReadParamsSchema.safeParse(rawParams);
          if (!parsed.success) {
            sendResponse(socket, reqId, {
              ok: false,
              code: 'bad_request',
              message: 'Invalid params for events.read',
            });
            return;
          }
          const currentStore = store;
          if (currentStore === null) {
            sendResponse(socket, reqId, {
              ok: false,
              code: 'shutting_down',
              message: 'Daemon is shutting down',
            });
            return;
          }
          let page = currentStore.readEventsAfter(parsed.data.afterSeq, parsed.data.limit);
          if (
            page.events.length === 0 &&
            parsed.data.waitMs !== undefined &&
            parsed.data.waitMs > 0 &&
            !shuttingDown
          ) {
            await waitForEventsOrTimeout(parsed.data.waitMs);
            if (shuttingDown || store === null) {
              sendResponse(socket, reqId, {
                ok: false,
                code: 'shutting_down',
                message: 'Daemon is shutting down',
              });
              return;
            }
            page = currentStore.readEventsAfter(parsed.data.afterSeq, parsed.data.limit);
          }
          sendResponse(socket, reqId, {
            ok: true,
            result: {
              events: page.events.map((ev) => ({
                seq: ev.seq,
                event: ProtocolEventSchema.parse(ev.event),
              })),
              lastSeq: page.lastSeq,
            },
          });
          return;
        }

        case 'query.item': {
          const parsed = QueryItemParamsSchema.safeParse(rawParams);
          if (!parsed.success) {
            sendResponse(socket, reqId, {
              ok: false,
              code: 'bad_request',
              message: 'Invalid params for query.item',
            });
            return;
          }
          const item = getItem(state, parsed.data.id);
          if (item === undefined) {
            sendResponse(socket, reqId, {
              ok: false,
              code: 'not_found',
              message: `Item '${parsed.data.id}' not found`,
            });
            return;
          }
          const progress = itemProgress(state, parsed.data.id);
          sendResponse(socket, reqId, {
            ok: true,
            result: { item, progress, seq },
          });
          return;
        }

        case 'query.obligation': {
          const parsed = QueryObligationParamsSchema.safeParse(rawParams);
          if (!parsed.success) {
            sendResponse(socket, reqId, {
              ok: false,
              code: 'bad_request',
              message: 'Invalid params for query.obligation',
            });
            return;
          }
          const obligation = getObligation(state, parsed.data.id);
          if (obligation === undefined) {
            sendResponse(socket, reqId, {
              ok: false,
              code: 'not_found',
              message: `Obligation '${parsed.data.id}' not found`,
            });
            return;
          }
          const holders = [...getObligationHolders(state, parsed.data.id)];
          sendResponse(socket, reqId, {
            ok: true,
            result: { obligation, holders, seq },
          });
          return;
        }

        case 'query.state': {
          const parsed = QueryStateParamsSchema.safeParse(rawParams);
          if (!parsed.success) {
            sendResponse(socket, reqId, {
              ok: false,
              code: 'bad_request',
              message: 'Invalid params for query.state',
            });
            return;
          }
          if (parsePrincipal(livePrincipal).kind !== 'system') {
            sendResponse(socket, reqId, {
              ok: false,
              code: 'forbidden_method',
              message: "Method 'query.state' is restricted to system:* principals",
            });
            return;
          }
          sendResponse(socket, reqId, {
            ok: true,
            result: { state, seq },
          });
          return;
        }

        case 'signal.ingest': {
          const parsedParams = SignalIngestParamsSchema.safeParse(rawParams);
          if (!parsedParams.success) {
            sendResponse(socket, reqId, {
              ok: false,
              code: 'bad_request',
              message: 'Invalid params for signal.ingest',
            });
            return;
          }
          if (parsePrincipal(livePrincipal).kind !== 'system') {
            sendResponse(socket, reqId, {
              ok: false,
              code: 'forbidden_method',
              message: "Method 'signal.ingest' is restricted to system:* principals",
            });
            return;
          }
          const slice = extractRawCommandSlice(line);
          if (!slice.ok) {
            sendResponse(socket, reqId, {
              ok: false,
              code: 'bad_request',
              message: slice.reason,
            });
            return;
          }
          const envelope = parsedParams.data.command;
          if (!isDirectSignalBodyCommand(envelope.type)) {
            sendResponse(socket, reqId, {
              ok: false,
              code: 'bad_request',
              message: `Method 'signal.ingest' only accepts 'signal.record' or 'signal.revise'`,
            });
            return;
          }
          if (!isActorAuthorizedForPrincipal(livePrincipal, envelope.actor)) {
            sendResponse(socket, reqId, {
              ok: false,
              code: 'forbidden_actor',
              message: `Principal '${livePrincipal}' cannot act as '${envelope.actor}'`,
            });
            return;
          }

          const meta = extractSignalIngestMeta(envelope);
          if (!meta.ok) {
            sendResponse(socket, reqId, {
              ok: false,
              code: 'bad_request',
              message: meta.message,
            });
            return;
          }

          const actualBody = parsedParams.data.body ?? '';
          const actualBodyBuf = Buffer.from(actualBody, 'utf8');
          const actualBytes = actualBodyBuf.byteLength;
          const actualHash = sha256Hex(actualBodyBuf);
          if (
            typeof meta.claimedHash !== 'string' ||
            meta.claimedHash !== actualHash ||
            typeof meta.claimedBytes !== 'number' ||
            !Number.isSafeInteger(meta.claimedBytes) ||
            meta.claimedBytes !== actualBytes
          ) {
            sendResponse(socket, reqId, {
              ok: false,
              code: 'bad_request',
              message: 'signal.ingest body does not match command bodyHash or bodyBytes',
            });
            return;
          }

          const rawBytes = Buffer.from(slice.rawCommandText, 'utf8');
          const validSignalId =
            typeof meta.signalId === 'string' && meta.signalId.trim().length > 0
              ? meta.signalId
              : null;
          const sentAtNum =
            typeof meta.sentAt === 'number' && Number.isSafeInteger(meta.sentAt) && meta.sentAt >= 0
              ? meta.sentAt
              : undefined;

          await runExclusiveCommandAndReply(socket, reqId, {
            envelope,
            rawCommandBytes: rawBytes,
            principal: livePrincipal,
            ...(liveCapabilities !== undefined ? { capabilities: liveCapabilities } : {}),
            ...(validSignalId !== null
              ? {
                  ingestBody: {
                    kind: meta.kind,
                    signalId: validSignalId,
                    body: actualBody,
                    bodyHash: actualHash,
                    ...(sentAtNum !== undefined ? { sentAt: sentAtNum } : {}),
                  },
                }
              : {}),
          });
          return;
        }

        case 'signal.get': {
          const parsed = SignalGetParamsSchema.safeParse(rawParams);
          if (!parsed.success) {
            sendResponse(socket, reqId, {
              ok: false,
              code: 'bad_request',
              message: 'Invalid params for signal.get',
            });
            return;
          }
          if (parsePrincipal(livePrincipal).kind !== 'system') {
            sendResponse(socket, reqId, {
              ok: false,
              code: 'forbidden_method',
              message: "Method 'signal.get' is restricted to system:* principals",
            });
            return;
          }
          const sig = getSignal(state, parsed.data.signalId);
          if (sig === undefined) {
            sendResponse(socket, reqId, {
              ok: false,
              code: 'not_found',
              message: `Signal '${parsed.data.signalId}' not found`,
            });
            return;
          }
          sendResponse(socket, reqId, {
            ok: true,
            result: {
              signal: {
                rev: sig.rev,
                redacted: sig.redacted,
                sentAt: sig.sentAt,
                bodyHash: sig.bodyHash,
                bodyAvailable: isSignalBodyAvailable(state, parsed.data.signalId),
              },
              seq,
            },
          });
          return;
        }

        case 'signal.body': {
          const parsed = SignalBodyParamsSchema.safeParse(rawParams);
          if (!parsed.success) {
            sendResponse(socket, reqId, {
              ok: false,
              code: 'bad_request',
              message: 'Invalid params for signal.body',
            });
            return;
          }
          if (parsePrincipal(livePrincipal).kind !== 'system') {
            sendResponse(socket, reqId, {
              ok: false,
              code: 'forbidden_method',
              message: "Method 'signal.body' is restricted to system:* principals",
            });
            return;
          }
          const sig = getSignal(state, parsed.data.signalId);
          if (sig === undefined || !isSignalBodyAvailable(state, parsed.data.signalId)) {
            sendResponse(socket, reqId, {
              ok: false,
              code: 'not_found',
              message: `Body for signal '${parsed.data.signalId}' is not available`,
            });
            return;
          }
          const targetRev = parsed.data.rev ?? sig.rev;
          if (targetRev < 1 || targetRev > sig.rev || bodiesStore === null) {
            sendResponse(socket, reqId, {
              ok: false,
              code: 'not_found',
              message: `Revision ${String(targetRev)} for signal '${parsed.data.signalId}' not found`,
            });
            return;
          }
          const stored = bodiesStore.getBody(parsed.data.signalId, targetRev);
          if (stored !== undefined) {
            sendResponse(socket, reqId, {
              ok: true,
              result: { body: stored.body, rev: stored.rev },
            });
            return;
          }
          if (targetRev === sig.rev && sig.bodyHash === EMPTY_BODY_SHA256) {
            sendResponse(socket, reqId, {
              ok: true,
              result: { body: '', rev: targetRev },
            });
            return;
          }
          sendResponse(socket, reqId, {
            ok: false,
            code: 'not_found',
            message: `Body for signal '${parsed.data.signalId}' rev ${String(targetRev)} not found`,
          });
          return;
        }

        case 'token.mintEphemeralLamb': {
          const parsed = TokenMintEphemeralLambParamsSchema.safeParse(rawParams);
          if (!parsed.success) {
            sendResponse(socket, reqId, {
              ok: false,
              code: 'bad_request',
              message: parsed.error.issues[0]?.message ?? 'Invalid params for token.mintEphemeralLamb',
            });
            return;
          }
          try {
            const minted = ephemeralTokens.mintEphemeralLamb(
              parsed.data.parentPartyId,
              parsed.data.ttlMs ?? 30 * 60_000,
              clock(),
            );
            sendResponse(socket, reqId, {
              ok: true,
              result: minted,
            });
          } catch (err) {
            sendResponse(socket, reqId, {
              ok: false,
              code: 'bad_request',
              message: err instanceof Error ? err.message : String(err),
            });
          }
          return;
        }

        default: {
          const ext = extensionByMethod.get(method);
          if (ext !== undefined) {
            try {
              const extResp = await ext.handleMethod(method, rawParams, livePrincipal, extensionCtx);
              if (extResp.ok) {
                sendResponse(socket, reqId, { ok: true, result: extResp.result });
              } else {
                sendResponse(socket, reqId, {
                  ok: false,
                  code: extResp.code,
                  message: extResp.message,
                });
              }
            } catch (err: unknown) {
              logger.error('rpc_extension_handler_failed', {
                method,
                error: err instanceof Error ? err.message : String(err),
              });
              sendResponse(socket, reqId, {
                ok: false,
                code: 'internal',
                message: 'Internal extension error',
              });
            }
            return;
          }
          sendResponse(socket, reqId, {
            ok: false,
            code: 'bad_request',
            message: `Unknown method '${method}'`,
          });
        }
      }
    };

    server = createServer((socket) => {
      activeSockets.add(socket);
      socket.setNoDelay(true);
      const reader = new NdjsonLineReader(MAX_IPC_REQUEST_BYTES);
      const connState: ConnectionState = { authenticatedToken: null };
      let socketChain: Promise<void> = Promise.resolve();

      socket.on('data', (chunk: Buffer) => {
        const frames = reader.pushFrames(chunk);
        for (const frame of frames) {
          if (frame.kind === 'oversize') {
            const errId = extractRequestIdFromHead(frame.head);
            const nextChain = socketChain.then(() => {
              try {
                sendResponse(socket, errId, {
                  ok: false,
                  code: 'bad_request',
                  message: `Request exceeds maximum size of ${String(MAX_IPC_REQUEST_BYTES)} bytes`,
                });
              } catch (err: unknown) {
                logger.error('socket_oversize_reply_failed', {
                  error: err instanceof Error ? err.message : String(err),
                });
              }
            });
            socketChain = nextChain;
            activeLineChains.add(nextChain);
            void nextChain
              .finally(() => {
                activeLineChains.delete(nextChain);
              })
              .catch(() => undefined);
            continue;
          }
          if (frame.line.trim().length === 0) {
            continue;
          }
          const nextChain = socketChain.then(async () => {
            try {
              await handleLine(socket, connState, frame.line);
            } catch (err: unknown) {
              logger.error('socket_line_unhandled_error', {
                error: err instanceof Error ? err.message : String(err),
              });
              try {
                const reqId = extractRequestIdFromHead(frame.line);
                sendResponse(socket, reqId, {
                  ok: false,
                  code: 'internal',
                  message: 'Internal server error',
                });
              } catch (replyErr: unknown) {
                logger.error('socket_error_reply_failed', {
                  error: replyErr instanceof Error ? replyErr.message : String(replyErr),
                });
              }
            }
          });
          socketChain = nextChain;
          activeLineChains.add(nextChain);
          void nextChain
            .finally(() => {
              activeLineChains.delete(nextChain);
            })
            .catch(() => undefined);
        }
      });

      socket.on('error', () => {
        activeSockets.delete(socket);
      });

      socket.on('close', () => {
        activeSockets.delete(socket);
      });
    });

    for (const ext of rpcExtensions) {
      await ext.onStartup?.(extensionCtx);
    }

    await new Promise<void>((resolveListen, rejectListen) => {
      if (server === null) {
        rejectListen(new Error('Server missing'));
        return;
      }
      server.once('error', rejectListen);
      server.listen(sockPath, () => {
        chmodSync(sockPath, 0o600);
        resolveListen();
      });
    });

    if (tickIntervalMs > 0) {
      tickTimer = setInterval(() => {
        void runExclusive(() => {
          runDaemonTickSync();
        }).catch((err: unknown) => {
          logger.error('background_tick_failed', {
            error: err instanceof Error ? err.message : String(err),
          });
        });
      }, tickIntervalMs);
    }

    if (queuePollIntervalMs > 0) {
      queueTimer = setInterval(() => {
        void runExclusive(async () => {
          await drainQueue();
        }).catch((err: unknown) => {
          logger.error('background_queue_failed', {
            error: err instanceof Error ? err.message : String(err),
          });
        });
      }, queuePollIntervalMs);
    }

    if (bodyRetentionMs !== undefined) {
      retentionTimer = setInterval(() => {
        void runExclusive(async () => {
          await runBodyRetention(false);
        }).catch((err: unknown) => {
          logger.error('background_retention_failed', {
            error: err instanceof Error ? err.message : String(err),
          });
        });
      }, bodyRetentionIntervalMs);
    }

    logger.info('daemon_listening', {
      seq,
      lastAt: lastStampedAt,
    });

    const stop = (): Promise<void> => {
      if (stopPromise !== null) {
        return stopPromise;
      }
      stopPromise = (async () => {
        shuttingDown = true;
        shutdownController.abort();
        if (tickTimer !== undefined) {
          clearInterval(tickTimer);
          tickTimer = undefined;
        }
        if (queueTimer !== undefined) {
          clearInterval(queueTimer);
          queueTimer = undefined;
        }
        if (retentionTimer !== undefined) {
          clearInterval(retentionTimer);
          retentionTimer = undefined;
        }
        wakeEventWaiters();

        if (server !== null) {
          const srv = server;
          server = null;
          const serverClosed = new Promise<void>((resolveClose) => {
            srv.close(() => resolveClose());
          });

          // Finish any in-flight command and flush already-queued line replies before closing sockets
          await mutexChain;
          await Promise.allSettled(Array.from(inFlightBackgroundBodyOps));
          await Promise.allSettled(Array.from(activeLineChains));

          for (const sock of activeSockets) {
            sock.end(() => {
              if (!sock.destroyed) {
                sock.destroy();
              }
            });
          }
          await serverClosed;
          for (const sock of activeSockets) {
            sock.destroy();
          }
          activeSockets.clear();
        } else {
          await mutexChain;
        }

        try {
          for (const ext of rpcExtensions) {
            try {
              await ext.onShutdown?.();
            } catch (err) {
              logger.error('rpc_extension_shutdown_failed', {
                error: err instanceof Error ? err.message : String(err),
              });
            }
          }
          if (bodiesStore !== null) {
            try {
              bodiesStore.close();
            } catch (err) {
              logger.error('bodies_close_failed', {
                error: err instanceof Error ? err.message : String(err),
              });
            } finally {
              bodiesStore = null;
            }
          }
          if (store !== null) {
            try {
              persistSnapshot('graceful_shutdown');
            } catch (err) {
              logger.error('snapshot_write_failed', {
                reason: 'graceful_shutdown',
                error: err instanceof Error ? err.message : String(err),
              });
            } finally {
              store.close();
              store = null;
            }
          }
        } finally {
          try {
            if (existsSync(sockPath)) {
              unlinkSync(sockPath);
            }
          } catch {
            // ignore unlink errors on shutdown
          }
          writerLock.release();
          externalSignal?.removeEventListener('abort', onExternalAbort);
        }

        logger.info('daemon_stopped', { seq });
      })();
      return stopPromise;
    };

    return {
      dataDir,
      sockPath,
      getSeq: () => seq,
      registerEphemeralToken: (reg: EphemeralTokenRegistration) => {
        ephemeralTokens.register(reg);
      },
      stop,
    };
  } catch (err) {
    if (tickTimer !== undefined) {
      clearInterval(tickTimer);
    }
    if (queueTimer !== undefined) {
      clearInterval(queueTimer);
    }
    if (retentionTimer !== undefined) {
      clearInterval(retentionTimer);
    }
    if (server !== null) {
      try {
        server.close();
      } catch {
        // ignore close errors
      }
    }
    if (bodiesStore !== null) {
      try {
        bodiesStore.close();
      } catch {
        // ignore close errors
      }
    }
    if (store !== null) {
      try {
        store.close();
      } catch {
        // ignore close errors
      }
    }
    writerLock.release();
    externalSignal?.removeEventListener('abort', onExternalAbort);
    throw err;
  }
}
