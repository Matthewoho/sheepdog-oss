import {
  EVENT_FORMAT_VERSION,
  EventSchema,
  KERNEL_VERSION,
  StateSchema,
  evolve,
  getSignal,
  initialState,
  isSignalBodyAvailable,
  type State,
} from '@sheepdog/kernel';
import { MissingDataDirError, StoreError, openStore } from '@sheepdog/store';
import { openBodiesReadOnly, type ReadOnlyBodiesReader } from './bodies-store.js';
import { deepEqualUnknown } from './deep-equal.js';

export const EXPECTED_SNAPSHOT_FINGERPRINT = `@sheepdog/kernel@${KERNEL_VERSION}:event-v${String(EVENT_FORMAT_VERSION)}`;

export interface VerificationReport {
  readonly ok: boolean;
  readonly seq: number;
  readonly commandCount: number;
  readonly snapshot: {
    readonly present: boolean;
    readonly seq?: number;
    readonly valid?: boolean;
  };
  readonly state: State;
  readonly errors: readonly string[];
}

/**
 * Verifies a data directory read-only without acquiring the writer lock.
 * Checks §2.3 store structural rules, replays every event through `@sheepdog/kernel`,
 * and verifies snapshot fingerprint, schema, bounds, and state equivalence if present.
 */
export function verifyDataDir(dataDir: string): VerificationReport {
  if (typeof dataDir !== 'string' || dataDir.trim().length === 0) {
    throw new Error('dataDir is required and has no default');
  }

  let store;
  try {
    store = openStore({ dataDir, readOnly: true });
  } catch (err) {
    if (
      err instanceof MissingDataDirError ||
      (err instanceof StoreError && err.code === 'not_found')
    ) {
      throw err;
    }
    if (err instanceof StoreError) {
      return {
        ok: false,
        seq: 0,
        commandCount: 0,
        snapshot: { present: false },
        state: initialState(),
        errors: [err.message],
      };
    }
    throw err;
  }

  try {
    const errors: string[] = [];
    const hintSnapSeq = store.readSnapshot()?.seq;
    let stateAtHintSeq: State | undefined = hintSnapSeq === 0 ? initialState() : undefined;
    let fullReplayState = initialState();
    let replayAborted = false;
    const latestSignalBodyBytes = new Map<string, number>();

    const structural = store.verifyStructural((batch) => {
      if (replayAborted) {
        return;
      }
      for (const stored of batch) {
        const parsed = EventSchema.safeParse(stored.event);
        if (!parsed.success) {
          errors.push(
            `Kernel event validation failed at seq ${String(stored.seq)}: ${parsed.error.issues[0]?.message ?? 'invalid event'}`,
          );
          replayAborted = true;
          return;
        }
        try {
          if (parsed.data.type === 'signal.recorded') {
            latestSignalBodyBytes.set(
              parsed.data.payload.skeleton.signalId,
              parsed.data.payload.skeleton.bodyBytes,
            );
          } else if (parsed.data.type === 'signal.revised') {
            latestSignalBodyBytes.set(
              parsed.data.payload.signalId,
              parsed.data.payload.bodyBytes,
            );
          }
          fullReplayState = evolve(fullReplayState, parsed.data);
          if (hintSnapSeq !== undefined && stored.seq === hintSnapSeq) {
            stateAtHintSeq = fullReplayState;
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          errors.push(`Kernel evolve failed at seq ${String(stored.seq)}: ${msg}`);
          replayAborted = true;
          return;
        }
      }
    });

    for (const err of structural.errors) {
      errors.push(err);
    }

    let snapshotSummary: VerificationReport['snapshot'] = { present: false };
    if (structural.snapshot.present) {
      const snapSeq = structural.snapshot.seq ?? -1;
      const snapFingerprint = structural.snapshot.fingerprint ?? '';
      const snapJson = structural.snapshot.stateJson ?? '';
      let snapValid = true;

      if (snapFingerprint !== EXPECTED_SNAPSHOT_FINGERPRINT) {
        errors.push(
          `Snapshot fingerprint mismatch: expected '${EXPECTED_SNAPSHOT_FINGERPRINT}', got '${snapFingerprint}'`,
        );
        snapValid = false;
      }

      if (snapSeq < 0 || snapSeq > structural.lastSeq) {
        errors.push(
          `Snapshot seq ${String(snapSeq)} is out of bounds for ledger seq ${String(structural.lastSeq)}`,
        );
        snapValid = false;
      }

      let parsedStateJson: unknown;
      if (snapValid) {
        try {
          parsedStateJson = JSON.parse(snapJson);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          errors.push(`Snapshot JSON is invalid: ${msg}`);
          snapValid = false;
        }
      }

      if (snapValid) {
        const parsedState = StateSchema.safeParse(parsedStateJson);
        if (!parsedState.success) {
          errors.push(
            `Snapshot state failed kernel StateSchema validation: ${parsedState.error.issues[0]?.message ?? 'invalid'}`,
          );
          snapValid = false;
        } else if (errors.length === 0) {
          if (stateAtHintSeq !== undefined && hintSnapSeq === snapSeq) {
            if (!deepEqualUnknown(parsedState.data, stateAtHintSeq)) {
              errors.push(
                `Snapshot state content at seq ${String(snapSeq)} diverges from full replay state`,
              );
              snapValid = false;
            }
          } else {
            // Concurrent snapshot changed after hint read: replay up to snapSeq directly
            let prefixState = initialState();
            let prefixCursor = 0;
            while (prefixCursor < snapSeq) {
              const limit = Math.min(5000, snapSeq - prefixCursor);
              const page = store.readEventsAfter(prefixCursor, limit);
              if (page.events.length === 0) {
                break;
              }
              for (const ev of page.events) {
                const parsedEv = EventSchema.safeParse(ev.event);
                if (!parsedEv.success) {
                  errors.push(`Snapshot prefix event invalid at seq ${String(ev.seq)}`);
                  snapValid = false;
                  break;
                }
                prefixState = evolve(prefixState, parsedEv.data);
                prefixCursor = ev.seq;
              }
              if (!snapValid) {
                break;
              }
            }
            if (snapValid && !deepEqualUnknown(parsedState.data, prefixState)) {
              errors.push(
                `Snapshot state content at seq ${String(snapSeq)} diverges from full replay state`,
              );
              snapValid = false;
            }
          }
        }
      }

      snapshotSummary = {
        present: true,
        seq: snapSeq,
        valid: snapValid,
      };
    }

    const latestRevBodyHashInDb = new Map<string, string>();
    let bodiesReader: ReadOnlyBodiesReader | null = null;
    try {
      bodiesReader = openBodiesReadOnly(dataDir);
      if (bodiesReader !== null && !replayAborted) {
        bodiesReader.forEachRow((row) => {
          const sig = getSignal(fullReplayState, row.signalId);
          if (sig === undefined || row.rev < 1 || row.rev > sig.rev) {
            errors.push(
              `bodies.db contains orphan row for signal '${row.signalId}' rev ${String(row.rev)}`,
            );
            return;
          }
          if (sig.redacted) {
            errors.push(
              `bodies.db still contains row for redacted signal '${row.signalId}' rev ${String(row.rev)}`,
            );
            return;
          }
          if (
            fullReplayState.bodiesExpiredBefore !== null &&
            sig.sentAt < fullReplayState.bodiesExpiredBefore
          ) {
            errors.push(
              `bodies.db still contains row for expired signal '${row.signalId}' rev ${String(row.rev)}`,
            );
            return;
          }
          if (row.rev === sig.rev) {
            latestRevBodyHashInDb.set(row.signalId, row.bodyHash);
          }
        });
      }
    } catch (err) {
      errors.push(
        `bodies.db verification failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      bodiesReader?.close();
    }

    if (!replayAborted) {
      for (const [signalId, bodyBytes] of latestSignalBodyBytes.entries()) {
        if (bodyBytes <= 0) {
          continue;
        }
        const sig = getSignal(fullReplayState, signalId);
        if (sig === undefined || !isSignalBodyAvailable(fullReplayState, signalId)) {
          continue;
        }
        const actualHash = latestRevBodyHashInDb.get(signalId);
        if (actualHash === undefined) {
          errors.push(
            `bodies.db is missing body for active signal '${signalId}' rev ${String(sig.rev)}`,
          );
        } else if (actualHash !== sig.bodyHash) {
          errors.push(
            `bodies.db body hash mismatch for signal '${signalId}' rev ${String(sig.rev)} (expected '${sig.bodyHash}', got '${actualHash}')`,
          );
        }
      }
    }

    return {
      ok: errors.length === 0,
      seq: structural.lastSeq,
      commandCount: structural.commandCount,
      snapshot: snapshotSummary,
      state: fullReplayState,
      errors,
    };
  } finally {
    store.close();
  }
}
