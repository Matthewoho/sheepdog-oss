import { describe, expect, it } from 'vitest';
import {
  EMPTY_BODY_SHA256,
  evolve,
  getGrant,
  getItem,
  getObligation,
  getParty,
  getSignal,
  initialState,
  isSignalBodyAvailable,
  itemProgress,
  StateSchema,
  type Event,
  type State,
} from '../src/index.js';
import {
  applyCommand,
  DEFAULT_POLICY_PARAMS,
  findEvents,
  rejectCommand,
} from './helpers.js';

const PROTO_IDS = ['__proto__', 'constructor', 'toString', 'valueOf', 'hasOwnProperty'] as const;

describe('Prototype-property ID safety (Spec 1.9)', () => {
  it('treats missing prototype-named IDs as not_found rather than hitting Object.prototype', () => {
    let state = initialState();
    state = applyCommand(state, {
      id: 'pol',
      type: 'policy.apply',
      actor: 'system',
      at: 0,
      payload: { version: 'v1', params: DEFAULT_POLICY_PARAMS },
    }).state;
    state = applyCommand(state, {
      id: 'reg-owner',
      type: 'party.register',
      actor: 'system',
      at: 0,
      payload: { partyId: 'owner1', kind: 'seat', roles: ['owner'] },
    }).state;

    for (const protoId of PROTO_IDS) {
      expect(getParty(state, protoId)).toBeUndefined();
      expect(getItem(state, protoId)).toBeUndefined();
      expect(getObligation(state, protoId)).toBeUndefined();
      expect(getGrant(state, protoId)).toBeUndefined();
      expect(getSignal(state, protoId)).toBeUndefined();
      expect(isSignalBodyAvailable(state, protoId)).toBe(false);

      expect(
        rejectCommand(state, {
          id: `missing-actor-${protoId}`,
          type: 'item.open',
          actor: protoId,
          at: 1,
          payload: { itemId: 'it1', title: 'X', responsible: 'owner1' },
        }).code,
      ).toBe('not_found');

      expect(
        rejectCommand(state, {
          id: `missing-item-${protoId}`,
          type: 'item.pin',
          actor: 'owner1',
          expectedRev: 1,
          at: 1,
          payload: { itemId: protoId },
        }).code,
      ).toBe('not_found');

      expect(
        rejectCommand(state, {
          id: `missing-ob-${protoId}`,
          type: 'obligation.acknowledge',
          actor: 'owner1',
          expectedRev: 1,
          at: 1,
          payload: { obligationId: protoId },
        }).code,
      ).toBe('not_found');

      expect(
        rejectCommand(state, {
          id: `missing-grant-${protoId}`,
          type: 'grant.revoke',
          actor: 'owner1',
          expectedRev: 1,
          at: 1,
          payload: { grantId: protoId },
        }).code,
      ).toBe('not_found');

      expect(
        rejectCommand(state, {
          id: `missing-sig-rev-${protoId}`,
          type: 'signal.revise',
          actor: 'system',
          expectedRev: 1,
          at: 1,
          payload: { signalId: protoId, bodyHash: EMPTY_BODY_SHA256, bodyBytes: 0 },
        }).code,
      ).toBe('not_found');

      expect(
        rejectCommand(state, {
          id: `missing-sig-red-${protoId}`,
          type: 'signal.redact',
          actor: 'system',
          at: 1,
          payload: { signalId: protoId, reason: 'recalled_at_source' },
        }).code,
      ).toBe('not_found');
    }
  });

  it('supports __proto__, constructor, toString, valueOf, hasOwnProperty across all entity kinds and JSON round-trip', () => {
    let state = initialState();
    const events: Event[] = [];
    const run = (cmd: Parameters<typeof applyCommand>[1]) => {
      const res = applyCommand(state, cmd);
      state = res.state;
      events.push(...res.events);
      return res;
    };

    run({
      id: 'constructor',
      type: 'policy.apply',
      actor: 'system',
      at: 0,
      payload: { version: 'toString', params: DEFAULT_POLICY_PARAMS },
    });

    run({
      id: 'reg-__proto__',
      type: 'party.register',
      actor: 'system',
      at: 1,
      payload: { partyId: '__proto__', kind: 'seat', roles: ['owner'] },
    });
    run({
      id: 'reg-constructor',
      type: 'party.register',
      actor: 'system',
      at: 1,
      payload: { partyId: 'constructor', kind: 'seat', roles: ['triage'] },
    });
    run({
      id: 'reg-toString',
      type: 'party.register',
      actor: 'system',
      at: 1,
      payload: { partyId: 'toString', kind: 'seat', roles: [] },
    });
    run({
      id: 'reg-valueOf',
      type: 'party.register',
      actor: 'system',
      at: 1,
      payload: { partyId: 'valueOf', kind: 'ephemeral', roles: [] },
    });
    run({
      id: 'reg-hasOwnProperty',
      type: 'party.register',
      actor: 'system',
      at: 1,
      payload: { partyId: 'hasOwnProperty', kind: 'seat', roles: [] },
    });

    // Open items with prototype IDs, including default triage ('constructor') and continues
    run({
      id: 'open-__proto__',
      type: 'item.open',
      actor: '__proto__',
      at: 10,
      payload: {
        itemId: '__proto__',
        title: 'Proto item',
        signals: ['toString', '__proto__'],
      },
    });
    expect(getItem(state, '__proto__')?.responsible).toBe('constructor');

    // Attach signal, handOff, pin, unpin
    run({
      id: 'sig-1',
      type: 'item.attachSignal',
      actor: 'toString',
      expectedRev: 1,
      at: 11,
      payload: { itemId: '__proto__', signal: 'hasOwnProperty' },
    });
    run({
      id: 'ho-1',
      type: 'item.handOff',
      actor: 'constructor',
      expectedRev: 2,
      at: 12,
      payload: {
        itemId: '__proto__',
        to: 'toString',
        ackObligationId: 'valueOf',
      },
    });

    // Create parent-child obligations with prototype IDs
    run({
      id: 'ob-constructor',
      type: 'obligation.create',
      actor: '__proto__',
      at: 15,
      payload: {
        obligationId: 'constructor',
        itemId: '__proto__',
        debtor: 'toString',
        creditor: 'hasOwnProperty',
        owes: 'result',
        parent: 'valueOf',
        responseBudgetMs: 100,
        outcomeBudgetMs: 200,
      },
    });
    run({
      id: 'ob-toString',
      type: 'obligation.create',
      actor: 'toString',
      at: 15,
      payload: {
        obligationId: 'toString',
        itemId: '__proto__',
        debtor: 'valueOf',
        creditor: 'toString',
        owes: 'clarification',
        parent: 'constructor',
      },
    });

    expect(itemProgress(state, '__proto__')).toEqual({
      phase: 'active',
      waitingOn: ['valueOf'],
      openObligations: ['constructor', 'toString', 'valueOf'],
    });

    // Issue and use grants with prototype IDs
    run({
      id: 'grant-__proto__',
      type: 'grant.issue',
      actor: '__proto__',
      at: 20,
      payload: {
        grantId: '__proto__',
        kind: 'one_off',
        effect: 'allow',
        scope: {
          tags: ['prod_write'],
          itemId: '__proto__',
          resource: 'valueOf',
          actor: ['toString'],
          requester: ['hasOwnProperty'],
        },
        usesLeft: 1,
        grantedBy: '__proto__',
        origin: 'click',
      },
    });

    const judgeRes = run({
      id: 'judge-hasOwnProperty',
      type: 'intent.judge',
      actor: 'system',
      at: 21,
      payload: {
        intent: {
          intentId: 'hasOwnProperty',
          actor: 'toString',
          itemId: '__proto__',
          itemIdProvenance: 'parsed',
          kind: 'do',
          resolution: 'parsed',
          tags: [{ tag: 'prod_write', provenance: 'parsed' }],
          resource: { ref: 'valueOf', provenance: 'parsed' },
          requester: { party: 'hasOwnProperty', provenance: 'structural' },
          enforcement: 'pre_hook',
        },
      },
    });
    const judged = findEvents(judgeRes.events, 'intent.judged')[0];
    expect(judged?.payload.decision).toBe('allow');
    expect(judged?.payload.consumedGrants).toEqual(['__proto__']);
    expect(getGrant(state, '__proto__')?.usesLeft).toBe(0);

    // Record, revise, and redact signals with prototype-named IDs
    run({
      id: 'sig-rec-proto',
      type: 'signal.record',
      actor: 'system',
      at: 22,
      payload: {
        skeleton: {
          signalId: '__proto__',
          source: 'constructor',
          sourceId: 'toString',
          channel: { id: 'valueOf', kind: 'group' },
          sender: { ref: 'hasOwnProperty', kind: 'human' },
          sentAt: 100,
          refs: { mentions: ['__proto__', 'constructor'] },
          contentType: 'text',
          bodyHash: 'a'.repeat(64),
          bodyBytes: 12,
        },
      },
    });
    expect(getSignal(state, '__proto__')).toMatchObject({
      rev: 1,
      redacted: false,
      sentAt: 100,
      bodyHash: 'a'.repeat(64),
      source: 'constructor',
      sourceId: 'toString',
      contentType: 'text',
    });
    expect(isSignalBodyAvailable(state, '__proto__')).toBe(true);

    run({
      id: 'sig-rev-proto',
      type: 'signal.revise',
      actor: 'system',
      expectedRev: 1,
      at: 23,
      payload: {
        signalId: '__proto__',
        bodyHash: 'b'.repeat(64),
        bodyBytes: 15,
      },
    });
    expect(getSignal(state, '__proto__')?.rev).toBe(2);

    run({
      id: 'sig-rec-ctor',
      type: 'signal.record',
      actor: 'system',
      at: 23,
      payload: {
        skeleton: {
          signalId: 'constructor',
          source: 'v1ledger',
          sourceId: 'hasOwnProperty',
          channel: { id: 'toString', kind: 'dm' },
          sender: { ref: '', kind: 'system' },
          sentAt: 200,
          refs: { mentions: [] },
          contentType: 'other',
          bodyHash: EMPTY_BODY_SHA256,
          bodyBytes: 0,
        },
      },
    });

    run({
      id: 'sig-red-proto',
      type: 'signal.redact',
      actor: 'system',
      expectedRev: 2,
      at: 24,
      payload: {
        signalId: '__proto__',
        reason: 'recalled_at_source',
      },
    });
    expect(getSignal(state, '__proto__')?.redacted).toBe(true);
    expect(getSignal(state, '__proto__')?.rev).toBe(2);
    expect(isSignalBodyAvailable(state, '__proto__')).toBe(false);
    expect(isSignalBodyAvailable(state, 'constructor')).toBe(true);

    // JSON round-trip + StateSchema.parse + full replay preserve __proto__ own properties
    const parsedJson = JSON.parse(JSON.stringify(state)) as State;
    const validatedState = StateSchema.parse(parsedJson);
    expect(validatedState).toStrictEqual(state);

    let replayed = initialState();
    for (const ev of events) {
      replayed = evolve(replayed, JSON.parse(JSON.stringify(ev)) as Event);
    }
    expect(replayed).toStrictEqual(state);
    expect(Object.getPrototypeOf(replayed.parties)).toBe(Object.prototype);
  });
});
