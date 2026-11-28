import { describe, expect, it } from 'vitest';
import {
  EMPTY_BODY_SHA256,
  decide,
  evolve,
  getItem,
  getSignal,
  initialState,
  isSignalBodyAvailable,
  listSignalIds,
  type Command,
  type Event,
  type SignalSkeleton,
} from '../src/index.js';
import { applyCommand, findEvents, rejectCommand, setupBaseState } from './helpers.js';

const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);

function makeSkeleton(overrides: Partial<SignalSkeleton> = {}): SignalSkeleton {
  return {
    signalId: 'v1ledger:om_test_0001',
    source: 'v1ledger',
    sourceId: 'om_test_0001',
    channel: { id: 'oc_test_group', kind: 'group' },
    sender: { ref: 'ou_test_u1', kind: 'human', org: 'ten_test_1' },
    sentAt: 1_700_000_000_000,
    refs: {
      replyTo: 'om_test_0000',
      thread: 'omt_test_1',
      root: 'om_test_0000',
      mentions: ['ou_test_u2'],
    },
    contentType: 'text',
    bodyHash: HASH_A,
    bodyBytes: 42,
    ...overrides,
  };
}

describe('Signal commands and state (Spec 003 Section 1)', () => {
  it('allows signal commands before policy.apply and restricts all four to system actor only', () => {
    let state = initialState();

    // Register a party with owner role so we can test non-system party rejection
    state = applyCommand(state, {
      id: 'reg-owner',
      type: 'party.register',
      actor: 'system',
      at: 1,
      payload: { partyId: 'owner1', kind: 'seat', roles: ['owner'] },
    }).state;

    // Non-system actors are rejected with forbidden (or invalid_payload when omitting expectedRev on modify)
    expect(
      rejectCommand(state, {
        id: 'party-rec',
        type: 'signal.record',
        actor: 'owner1',
        at: 2,
        payload: { skeleton: makeSkeleton() },
      }).code,
    ).toBe('forbidden');

    expect(
      rejectCommand(state, {
        id: 'unreg-rec',
        type: 'signal.record',
        actor: 'ghost',
        at: 2,
        payload: { skeleton: makeSkeleton() },
      }).code,
    ).toBe('not_found');

    expect(
      rejectCommand(state, {
        id: 'party-exp',
        type: 'signal.expireBodies',
        actor: 'owner1',
        at: 2,
        payload: { before: 100 },
      }).code,
    ).toBe('forbidden');

    // System can record signals even before policy.apply
    const rec = applyCommand(state, {
      id: 'sys-rec-1',
      type: 'signal.record',
      actor: 'system',
      at: 10,
      payload: { skeleton: makeSkeleton() },
    });
    state = rec.state;
    expect(rec.events).toHaveLength(1);
    expect(rec.events[0]?.type).toBe('signal.recorded');
    expect(Object.keys(rec.events[0]?.payload ?? {})).toEqual(['skeleton']);
    expect(Object.keys(getSignal(state, 'v1ledger:om_test_0001') ?? {}).sort()).toEqual([
      'bodyHash',
      'channel',
      'contentType',
      'redacted',
      'rev',
      'sender',
      'sentAt',
      'source',
      'sourceId',
    ]);
    expect(getSignal(state, 'v1ledger:om_test_0001')).toMatchObject({
      rev: 1,
      redacted: false,
      sentAt: 1_700_000_000_000,
      bodyHash: HASH_A,
      source: 'v1ledger',
      sourceId: 'om_test_0001',
      contentType: 'text',
    });
    expect(isSignalBodyAvailable(state, 'v1ledger:om_test_0001')).toBe(true);
    expect(listSignalIds(state)).toEqual(['v1ledger:om_test_0001']);

    // Party attempting revise/redact without expectedRev fails invalid_payload; with expectedRev fails forbidden
    expect(
      rejectCommand(state, {
        id: 'party-rev-norev',
        type: 'signal.revise',
        actor: 'owner1',
        at: 11,
        payload: { signalId: 'v1ledger:om_test_0001', bodyHash: HASH_B, bodyBytes: 10 },
      }).code,
    ).toBe('invalid_payload');
    expect(
      rejectCommand(state, {
        id: 'party-rev-withrev',
        type: 'signal.revise',
        actor: 'owner1',
        expectedRev: 1,
        at: 11,
        payload: { signalId: 'v1ledger:om_test_0001', bodyHash: HASH_B, bodyBytes: 10 },
      }).code,
    ).toBe('forbidden');
    expect(
      rejectCommand(state, {
        id: 'party-red-norev',
        type: 'signal.redact',
        actor: 'owner1',
        at: 11,
        payload: { signalId: 'v1ledger:om_test_0001', reason: 'owner_request' },
      }).code,
    ).toBe('invalid_payload');
      expect(
        rejectCommand(state, {
          id: 'party-red-withrev',
          type: 'signal.redact',
          actor: 'owner1',
          expectedRev: 1,
          at: 11,
          payload: { signalId: 'v1ledger:om_test_0001', reason: 'owner_request' },
        }).code,
      ).toBe('forbidden');

    // System attempting signal.revise without expectedRev MUST fail invalid_payload (Mutation #18)
    expect(
      rejectCommand(state, {
        id: 'sys-rev-norev',
        type: 'signal.revise',
        actor: 'system',
        at: 12,
        payload: { signalId: 'v1ledger:om_test_0001', bodyHash: HASH_B, bodyBytes: 10 },
      }).code,
    ).toBe('invalid_payload');
  });

  it('enforces signal.record, signal.revise, signal.redact, and signal.expireBodies rules', () => {
    let state = setupBaseState();

    // Reject duplicate signalId and expectedRev on create/global commands
    state = applyCommand(state, {
      id: 'rec-1',
      type: 'signal.record',
      actor: 'system',
      at: 100,
      payload: {
        skeleton: makeSkeleton({
          signalId: 'sig-1',
          sourceId: 'om_test_1',
          sentAt: 1000,
          sender: { ref: '', kind: 'system' },
          refs: { mentions: [] },
        }),
      },
    }).state;

    expect(
      rejectCommand(state, {
        id: 'rec-dup',
        type: 'signal.record',
        actor: 'system',
        at: 101,
        payload: { skeleton: makeSkeleton({ signalId: 'sig-1', sourceId: 'om_test_1' }) },
      }).code,
    ).toBe('already_exists');

    expect(
      rejectCommand(state, {
        id: 'rec-with-rev',
        type: 'signal.record',
        actor: 'system',
        expectedRev: 1,
        at: 101,
        payload: { skeleton: makeSkeleton({ signalId: 'sig-new' }) },
      }).code,
    ).toBe('invalid_payload');

    expect(
      rejectCommand(state, {
        id: 'exp-with-rev',
        type: 'signal.expireBodies',
        actor: 'system',
        expectedRev: 1,
        at: 101,
        payload: { before: 500 },
      }).code,
    ).toBe('invalid_payload');

    // Empty vs non-empty bodyHash/bodyBytes mismatch rejected as invalid_payload
    expect(
      rejectCommand(state, {
        id: 'bad-empty-hash',
        type: 'signal.record',
        actor: 'system',
        at: 101,
        payload: { skeleton: makeSkeleton({ signalId: 'sig-bad1', bodyHash: HASH_A, bodyBytes: 0 }) },
      }).code,
    ).toBe('invalid_payload');
    expect(
      rejectCommand(state, {
        id: 'bad-nonempty-hash',
        type: 'signal.record',
        actor: 'system',
        at: 101,
        payload: {
          skeleton: makeSkeleton({ signalId: 'sig-bad2', bodyHash: EMPTY_BODY_SHA256, bodyBytes: 5 }),
        },
      }).code,
    ).toBe('invalid_payload');

    // signal.revise negative paths: missing expectedRev, not_found, stale, same bodyHash (Mutations #15, #18)
    expect(
      rejectCommand(state, {
        id: 'rev-no-expected-rev',
        type: 'signal.revise',
        actor: 'system',
        at: 102,
        payload: { signalId: 'sig-1', bodyHash: HASH_B, bodyBytes: 10 },
      }).code,
    ).toBe('invalid_payload');

    expect(
      rejectCommand(state, {
        id: 'rev-missing',
        type: 'signal.revise',
        actor: 'system',
        expectedRev: 1,
        at: 102,
        payload: { signalId: 'no-such-signal', bodyHash: HASH_B, bodyBytes: 10 },
      }).code,
    ).toBe('not_found');

    expect(
      rejectCommand(state, {
        id: 'rev-stale',
        type: 'signal.revise',
        actor: 'system',
        expectedRev: 99,
        at: 102,
        payload: { signalId: 'sig-1', bodyHash: HASH_B, bodyBytes: 10 },
      }).code,
    ).toBe('stale');

    expect(
      rejectCommand(state, {
        id: 'rev-same-hash',
        type: 'signal.revise',
        actor: 'system',
        expectedRev: 1,
        at: 102,
        payload: { signalId: 'sig-1', bodyHash: HASH_A, bodyBytes: 42 },
      }).code,
    ).toBe('invalid_state');

    // Valid signal.revise A -> B -> A -> B oscillation
    state = applyCommand(state, {
      id: 'rev-ok-2',
      type: 'signal.revise',
      actor: 'system',
      expectedRev: 1,
      at: 103,
      payload: { signalId: 'sig-1', bodyHash: HASH_B, bodyBytes: 20 },
    }).state;
    expect(getSignal(state, 'sig-1')).toMatchObject({
      rev: 2,
      redacted: false,
      sentAt: 1000,
      bodyHash: HASH_B,
    });

    // Revise back to HASH_A is valid (revising to previously seen content)
    state = applyCommand(state, {
      id: 'rev-ok-3-back-to-a',
      type: 'signal.revise',
      actor: 'system',
      expectedRev: 2,
      at: 103,
      payload: { signalId: 'sig-1', bodyHash: HASH_A, bodyBytes: 42 },
    }).state;
    expect(getSignal(state, 'sig-1')).toMatchObject({
      rev: 3,
      redacted: false,
      sentAt: 1000,
      bodyHash: HASH_A,
    });

    // Revise to empty body
    state = applyCommand(state, {
      id: 'rev-empty',
      type: 'signal.revise',
      actor: 'system',
      expectedRev: 3,
      at: 104,
      payload: { signalId: 'sig-1', bodyHash: EMPTY_BODY_SHA256, bodyBytes: 0 },
    }).state;
    expect(getSignal(state, 'sig-1')?.rev).toBe(4);

    // signal.redact negative paths: not_found, stale
    expect(
      rejectCommand(state, {
        id: 'red-missing',
        type: 'signal.redact',
        actor: 'system',
        at: 105,
        payload: { signalId: 'no-such-signal', reason: 'recalled_at_source' },
      }).code,
    ).toBe('not_found');

    expect(
      rejectCommand(state, {
        id: 'red-stale',
        type: 'signal.redact',
        actor: 'system',
        expectedRev: 1,
        at: 105,
        payload: { signalId: 'sig-1', reason: 'recalled_at_source' },
      }).code,
    ).toBe('stale');

    // Valid signal.redact
    state = applyCommand(state, {
      id: 'red-ok',
      type: 'signal.redact',
      actor: 'system',
      expectedRev: 4,
      at: 106,
      payload: { signalId: 'sig-1', reason: 'recalled_at_source' },
    }).state;
    expect(getSignal(state, 'sig-1')?.redacted).toBe(true);
    expect(getSignal(state, 'sig-1')?.rev).toBe(4);
    expect(isSignalBodyAvailable(state, 'sig-1')).toBe(false);

    // Re-redact or revise after redact -> invalid_state
    expect(
      rejectCommand(state, {
        id: 'red-again',
        type: 'signal.redact',
        actor: 'system',
        at: 107,
        payload: { signalId: 'sig-1', reason: 'owner_request' },
      }).code,
    ).toBe('invalid_state');

    expect(
      rejectCommand(state, {
        id: 'rev-after-red',
        type: 'signal.revise',
        actor: 'system',
        expectedRev: 4,
        at: 107,
        payload: { signalId: 'sig-1', bodyHash: HASH_A, bodyBytes: 5 },
      }).code,
    ).toBe('invalid_state');

    // Record two signals at sentAt=1500 and sentAt=2000 for expiry boundary checks
    state = applyCommand(state, {
      id: 'rec-2',
      type: 'signal.record',
      actor: 'system',
      at: 110,
      payload: { skeleton: makeSkeleton({ signalId: 'sig-2', sourceId: 'om_2', sentAt: 1500 }) },
    }).state;
    state = applyCommand(state, {
      id: 'rec-3',
      type: 'signal.record',
      actor: 'system',
      at: 111,
      payload: { skeleton: makeSkeleton({ signalId: 'sig-3', sourceId: 'om_3', sentAt: 2000 }) },
    }).state;

    // Expire before 2000: sig-2 (1500 < 2000) unavailable; sig-3 (2000 >= 2000) still available!
    const exp1 = applyCommand(state, {
      id: 'exp-1',
      type: 'signal.expireBodies',
      actor: 'system',
      at: 120,
      payload: { before: 2000 },
    });
    state = exp1.state;
    expect(findEvents(exp1.events, 'signal.bodiesExpired')).toHaveLength(1);
    expect(state.bodiesExpiredBefore).toBe(2000);
    expect(isSignalBodyAvailable(state, 'sig-2')).toBe(false);
    expect(isSignalBodyAvailable(state, 'sig-3')).toBe(true);

    // Equal before -> ok([])
    const expEq = applyCommand(state, {
      id: 'exp-eq',
      type: 'signal.expireBodies',
      actor: 'system',
      at: 121,
      payload: { before: 2000 },
    });
    expect(expEq.events).toEqual([]);
    expect(expEq.state).toBe(state);

    // Decreasing before -> invalid_state
    expect(
      rejectCommand(state, {
        id: 'exp-back',
        type: 'signal.expireBodies',
        actor: 'system',
        at: 122,
        payload: { before: 1999 },
      }).code,
    ).toBe('invalid_state');

    // item.attachSignal still does not require signal to exist in state.signals (Spec 003 §1.8)
    state = applyCommand(state, {
      id: 'open-item',
      type: 'item.open',
      actor: 'seatA',
      at: 130,
      payload: { itemId: 'item-1', title: 'Attach unchecked signal' },
    }).state;
    state = applyCommand(state, {
      id: 'attach-unseen',
      type: 'item.attachSignal',
      actor: 'seatA',
      expectedRev: 1,
      at: 131,
      payload: { itemId: 'item-1', signal: 'unrecorded-signal-ref' },
    }).state;
    expect(getItem(state, 'item-1')?.signals).toEqual(['unrecorded-signal-ref']);
  });

  it('rejects unknown fields or body field injected into signal commands and events', () => {
    const state = setupBaseState();
    const withBodyInCmd = {
      id: 'bad-cmd-body',
      type: 'signal.record',
      actor: 'system',
      at: 1,
      payload: {
        skeleton: {
          ...makeSkeleton(),
          body: 'secret body must not enter command',
        },
      },
    } as unknown as Command;
    const dec = decide(state, withBodyInCmd);
    expect(dec.ok).toBe(false);
    if (!dec.ok) {
      expect(dec.rejection.code).toBe('invalid_payload');
    }

    // Verify JSON round-trip replay preserves signal state identically
    const rec = applyCommand(state, {
      id: 'rt-rec',
      type: 'signal.record',
      actor: 'system',
      at: 5,
      payload: { skeleton: makeSkeleton() },
    });
    const evJson = JSON.parse(JSON.stringify(rec.events[0])) as Event;
    const replayed = evolve(state, evJson);
    expect(replayed).toStrictEqual(rec.state);

    // Media and file content types are accepted cleanly (Spec 003 v2 §1 & §7.0)
    const mediaRec = applyCommand(state, {
      id: 'rec-media',
      type: 'signal.record',
      actor: 'system',
      at: 6,
      payload: { skeleton: makeSkeleton({ signalId: 'sig-media', contentType: 'media' }) },
    });
    expect(mediaRec.events[0]?.type).toBe('signal.recorded');
    const fileRec = applyCommand(mediaRec.state, {
      id: 'rec-file',
      type: 'signal.record',
      actor: 'system',
      at: 7,
      payload: { skeleton: makeSkeleton({ signalId: 'sig-file', contentType: 'file' }) },
    });
    expect(fileRec.events[0]?.type).toBe('signal.recorded');
  });
});
