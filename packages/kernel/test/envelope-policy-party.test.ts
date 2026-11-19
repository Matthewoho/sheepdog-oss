import { describe, expect, it } from 'vitest';
import {
  decide,
  evolve,
  getItem,
  initialState,
  type Command,
  type Event,
} from '../src/index.js';
import {
  applyCommand,
  DEFAULT_POLICY_PARAMS,
  findEvents,
  rejectCommand,
  setupBaseState,
} from './helpers.js';

describe('Envelope, Policy, Party, and Clock basics', () => {
  it('rejects malformed payloads with invalid_payload without throwing', () => {
    const state = setupBaseState();

    const invalidInputs: unknown[] = [
      null,
      {},
      { id: '', type: 'clock.tick', actor: 'system', at: 1, payload: {} },
      { id: 'c1', type: 'clock.tick', actor: 'system', at: -1, payload: {} },
      { id: 'c2', type: 'clock.tick', actor: 'system', at: Number.NaN, payload: {} },
      { id: 'c3', type: 'clock.tick', actor: 'system', at: 1, expectedRev: 1, payload: {} },
      { id: 'c4', type: 'clock.tick', actor: 'system', at: 1, payload: { extra: true } },
      {
        id: 'c5',
        type: 'party.register',
        actor: 'system',
        at: 1,
        payload: { partyId: 'system', kind: 'seat', roles: [] },
      },
      {
        id: 'c6',
        type: 'party.register',
        actor: 'system',
        at: 1,
        payload: { partyId: 'extBad', kind: 'external', roles: ['owner'] },
      },
      {
        id: 'c7',
        type: 'item.pin',
        actor: 'seatA',
        at: 1,
        payload: { itemId: 'item1' },
      },
      {
        id: 'c8',
        type: 'obligation.create',
        actor: 'system',
        at: 1,
        payload: {
          obligationId: 'ob1',
          itemId: 'item1',
          debtor: 'seatA',
          creditor: 'seatA',
          owes: 'response',
        },
      },
      {
        id: 'c9',
        type: 'obligation.create',
        actor: 'system',
        at: 1,
        payload: {
          obligationId: 'ob1',
          itemId: 'item1',
          debtor: 'seatA',
          creditor: 'seatB',
          owes: 'response',
          ladder: [
            { afterMs: 200, action: 'remind_debtor' },
            { afterMs: 100, action: 'notify_creditor' },
          ],
        },
      },
      {
        id: 'c10',
        type: 'obligation.create',
        actor: 'system',
        at: 1,
        payload: {
          obligationId: 'ob1',
          itemId: 'item1',
          debtor: 'seatA',
          creditor: 'seatB',
          owes: 'response',
          ladder: [{ afterMs: 100, action: 'escalate' }],
        },
      },
    ];

    for (const raw of invalidInputs) {
      const res = decide(state, raw as Command);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.rejection.code).toBe('invalid_payload');
      }
    }
  });

  it('blocks commands other than policy.apply and party.register before policy is applied (F7)', () => {
    let state = initialState();

    state = applyCommand(state, {
      id: 'p1',
      type: 'party.register',
      actor: 'system',
      at: 10,
      payload: { partyId: 'owner1', kind: 'seat', roles: ['owner'] },
    }).state;
    state = applyCommand(state, {
      id: 'p2',
      type: 'party.register',
      actor: 'owner1',
      at: 11,
      payload: { partyId: 'seatA', kind: 'seat', roles: [] },
    }).state;

    const blocked: Command[] = [
      { id: 't1', type: 'clock.tick', actor: 'system', at: 20, payload: {} },
      {
        id: 'i1',
        type: 'item.open',
        actor: 'owner1',
        at: 20,
        payload: { itemId: 'item1', title: 'Blocked', responsible: 'seatA' },
      },
      {
        id: 'i2',
        type: 'item.attachSignal',
        actor: 'owner1',
        expectedRev: 1,
        at: 20,
        payload: { itemId: 'item1', signal: 'sig1' },
      },
      {
        id: 'i3',
        type: 'item.handOff',
        actor: 'owner1',
        expectedRev: 1,
        at: 20,
        payload: { itemId: 'item1', to: 'seatA', ackObligationId: 'ack-blocked' },
      },
      {
        id: 'i4',
        type: 'item.pin',
        actor: 'owner1',
        expectedRev: 1,
        at: 20,
        payload: { itemId: 'item1' },
      },
      {
        id: 'i5',
        type: 'item.unpin',
        actor: 'owner1',
        expectedRev: 1,
        at: 20,
        payload: { itemId: 'item1' },
      },
      {
        id: 'i6',
        type: 'item.close',
        actor: 'owner1',
        expectedRev: 1,
        at: 20,
        payload: { itemId: 'item1' },
      },
      {
        id: 'i7',
        type: 'item.reopen',
        actor: 'owner1',
        expectedRev: 1,
        at: 20,
        payload: { itemId: 'item1' },
      },
      {
        id: 'o1',
        type: 'obligation.create',
        actor: 'system',
        at: 20,
        payload: {
          obligationId: 'ob1',
          itemId: 'item1',
          debtor: 'seatA',
          creditor: 'owner1',
          owes: 'response',
        },
      },
      {
        id: 'o2',
        type: 'obligation.acknowledge',
        actor: 'seatA',
        expectedRev: 1,
        at: 20,
        payload: { obligationId: 'ob1' },
      },
      {
        id: 'o3',
        type: 'obligation.settle',
        actor: 'system',
        at: 20,
        payload: { obligationId: 'ob1', evidence: { kind: 'click', ref: 'x' } },
      },
      {
        id: 'o4',
        type: 'obligation.claim',
        actor: 'system',
        at: 20,
        payload: { obligationId: 'ob1', source: 'inferred' },
      },
      {
        id: 'o5',
        type: 'obligation.confirm',
        actor: 'owner1',
        expectedRev: 1,
        at: 20,
        payload: { obligationId: 'ob1' },
      },
      {
        id: 'o6',
        type: 'obligation.dispute',
        actor: 'owner1',
        expectedRev: 1,
        at: 20,
        payload: { obligationId: 'ob1', reason: 'nope' },
      },
      {
        id: 'o7',
        type: 'obligation.withdraw',
        actor: 'owner1',
        expectedRev: 1,
        at: 20,
        payload: { obligationId: 'ob1' },
      },
      {
        id: 'o8',
        type: 'obligation.drop',
        actor: 'seatA',
        expectedRev: 1,
        at: 20,
        payload: { obligationId: 'ob1', reason: 'cant' },
      },
      {
        id: 'o9',
        type: 'obligation.terminate',
        actor: 'owner1',
        expectedRev: 1,
        at: 20,
        payload: { obligationId: 'ob1' },
      },
      {
        id: 'o10',
        type: 'obligation.delegate',
        actor: 'seatA',
        expectedRev: 1,
        at: 20,
        payload: { obligationId: 'ob1', to: 'owner1', ackObligationId: 'ack2' },
      },
      {
        id: 'o11',
        type: 'obligation.assign',
        actor: 'owner1',
        expectedRev: 1,
        at: 20,
        payload: { obligationId: 'ob1', to: 'seatA' },
      },
      {
        id: 'g1',
        type: 'grant.issue',
        actor: 'owner1',
        at: 20,
        payload: {
          grantId: 'gr1',
          kind: 'standing',
          effect: 'allow',
          scope: { tags: ['prod_write'] },
          grantedBy: 'owner1',
          origin: 'profile',
        },
      },
      {
        id: 'g2',
        type: 'grant.revoke',
        actor: 'owner1',
        expectedRev: 1,
        at: 20,
        payload: { grantId: 'gr1' },
      },
      {
        id: 'j1',
        type: 'intent.judge',
        actor: 'system',
        at: 20,
        payload: {
          intent: {
            intentId: 'int1',
            actor: 'owner1',
            kind: 'do',
            resolution: 'parsed',
            tags: [],
            enforcement: 'pre_hook',
          },
        },
      },
    ];
    expect(blocked).toHaveLength(22);

    for (const cmd of blocked) {
      const rej = rejectCommand(state, cmd);
      expect(rej.code, `Expected invalid_state before policy for ${cmd.type}`).toBe('invalid_state');
    }

    const forbiddenPolicy = rejectCommand(state, {
      id: 'pol-bad',
      type: 'policy.apply',
      actor: 'owner1',
      at: 30,
      payload: { version: 'v1', params: DEFAULT_POLICY_PARAMS },
    });
    expect(forbiddenPolicy.code).toBe('forbidden');

    const applied = applyCommand(state, {
      id: 'pol-ok',
      type: 'policy.apply',
      actor: 'system',
      at: 30,
      payload: { version: 'v1', params: DEFAULT_POLICY_PARAMS },
    });
    expect(applied.state.policy?.version).toBe('v1');
    expect(applied.events[0]?.type).toBe('policy.applied');
  });

  it('requires expectedRev on party modify commands returning invalid_payload before not_found, and checks stale across entities (F21)', () => {
    let state = setupBaseState();
    state = applyCommand(state, {
      id: 'open-1',
      type: 'item.open',
      actor: 'seatA',
      at: 10,
      payload: { itemId: 'item1', title: 'Stale test', responsible: 'seatA' },
    }).state;
    state = applyCommand(state, {
      id: 'ob-1',
      type: 'obligation.create',
      actor: 'seatA',
      at: 10,
      payload: {
        obligationId: 'ob1',
        itemId: 'item1',
        debtor: 'seatA',
        creditor: 'seatB',
        owes: 'result',
      },
    }).state;
    state = applyCommand(state, {
      id: 'g-1',
      type: 'grant.issue',
      actor: 'owner1',
      at: 10,
      payload: {
        grantId: 'g1',
        kind: 'standing',
        effect: 'allow',
        scope: { tags: ['prod_write'] },
        grantedBy: 'owner1',
        origin: 'profile',
      },
    }).state;

    // Missing expectedRev on non-existent targets returns invalid_payload (before not_found)
    const missingRevNonExistent: Command[] = [
      {
        id: 'mr1',
        type: 'item.pin',
        actor: 'seatA',
        at: 20,
        payload: { itemId: 'nonexistent-item' },
      },
      {
        id: 'mr2',
        type: 'obligation.acknowledge',
        actor: 'seatA',
        at: 20,
        payload: { obligationId: 'nonexistent-ob' },
      },
      {
        id: 'mr3',
        type: 'grant.revoke',
        actor: 'owner1',
        at: 20,
        payload: { grantId: 'nonexistent-grant' },
      },
    ];
    for (const cmd of missingRevNonExistent) {
      expect(rejectCommand(state, cmd).code).toBe('invalid_payload');
    }

    // Stale expectedRev rejected on item.attachSignal, item.pin, item.unpin, item.handOff, item.close, item.reopen, obligation.*, grant.revoke
    const staleCommands: Command[] = [
      {
        id: 's0',
        type: 'item.attachSignal',
        actor: 'seatA',
        expectedRev: 99,
        at: 20,
        payload: { itemId: 'item1', signal: 'sig-stale' },
      },
      {
        id: 's1',
        type: 'item.pin',
        actor: 'seatA',
        expectedRev: 99,
        at: 20,
        payload: { itemId: 'item1' },
      },
      {
        id: 's2',
        type: 'item.handOff',
        actor: 'seatA',
        expectedRev: 99,
        at: 20,
        payload: { itemId: 'item1', to: 'seatB', ackObligationId: 'ack-stale' },
      },
      {
        id: 's3',
        type: 'item.close',
        actor: 'owner1',
        expectedRev: 99,
        at: 20,
        payload: { itemId: 'item1', terminateOpen: true },
      },
      {
        id: 's4',
        type: 'obligation.acknowledge',
        actor: 'seatA',
        expectedRev: 99,
        at: 20,
        payload: { obligationId: 'ob1' },
      },
      {
        id: 's5',
        type: 'grant.revoke',
        actor: 'owner1',
        expectedRev: 99,
        at: 20,
        payload: { grantId: 'g1' },
      },
    ];
    for (const cmd of staleCommands) {
      expect(rejectCommand(state, cmd).code).toBe('stale');
    }

    // Pin item1 then check stale on item.unpin; close item1 then check stale on item.reopen
    state = applyCommand(state, {
      id: 'pin-for-stale',
      type: 'item.pin',
      actor: 'seatA',
      expectedRev: 1,
      at: 21,
      payload: { itemId: 'item1' },
    }).state;
    expect(
      rejectCommand(state, {
        id: 's6',
        type: 'item.unpin',
        actor: 'seatA',
        expectedRev: 1,
        at: 22,
        payload: { itemId: 'item1' },
      }).code,
    ).toBe('stale');

    state = applyCommand(state, {
      id: 'close-for-stale',
      type: 'item.close',
      actor: 'owner1',
      expectedRev: 2,
      at: 23,
      payload: { itemId: 'item1', terminateOpen: true },
    }).state;
    expect(
      rejectCommand(state, {
        id: 's7',
        type: 'item.reopen',
        actor: 'seatA',
        expectedRev: 2,
        at: 24,
        payload: { itemId: 'item1' },
      }).code,
    ).toBe('stale');
  });

  it('supports party.register positive and negative rules', () => {
    let state = initialState();

    expect(
      rejectCommand(state, {
        id: 'reg-unreg',
        type: 'party.register',
        actor: 'unknownOwner',
        at: 1,
        payload: { partyId: 'a', kind: 'seat', roles: [] },
      }).code,
    ).toBe('not_found');

    state = applyCommand(state, {
      id: 'reg-owner',
      type: 'party.register',
      actor: 'system',
      at: 1,
      payload: { partyId: 'owner1', kind: 'seat', roles: ['owner'] },
    }).state;

    state = applyCommand(state, {
      id: 'reg-seatA',
      type: 'party.register',
      actor: 'owner1',
      at: 2,
      payload: { partyId: 'seatA', kind: 'seat', roles: [] },
    }).state;

    expect(
      rejectCommand(state, {
        id: 'reg-forbid',
        type: 'party.register',
        actor: 'seatA',
        at: 3,
        payload: { partyId: 'seatB', kind: 'seat', roles: [] },
      }).code,
    ).toBe('forbidden');

    expect(
      rejectCommand(state, {
        id: 'reg-dup',
        type: 'party.register',
        actor: 'owner1',
        at: 4,
        payload: { partyId: 'seatA', kind: 'ephemeral', roles: [] },
      }).code,
    ).toBe('already_exists');
  });

  it('enforces clock.tick monotonicity, idempotent repeat ticks, and event ordering', () => {
    let state = setupBaseState();

    expect(
      rejectCommand(state, {
        id: 'tick-forbid',
        type: 'clock.tick',
        actor: 'owner1',
        at: 100,
        payload: {},
      }).code,
    ).toBe('forbidden');

    state = applyCommand(state, {
      id: 'open-c',
      type: 'item.open',
      actor: 'seatA',
      at: 0,
      payload: { itemId: 'item-c', title: 'C', responsible: 'seatA' },
    }).state;
    state = applyCommand(state, {
      id: 'open-b',
      type: 'item.open',
      actor: 'seatA',
      at: 0,
      payload: { itemId: 'item-b', title: 'B', responsible: 'seatA' },
    }).state;
    state = applyCommand(state, {
      id: 'open-a',
      type: 'item.open',
      actor: 'seatA',
      at: 0,
      payload: { itemId: 'item-a', title: 'A', responsible: 'seatA' },
    }).state;

    state = applyCommand(state, {
      id: 'ob-z',
      type: 'obligation.create',
      actor: 'seatA',
      at: 0,
      payload: {
        obligationId: 'ob-z',
        itemId: 'item-a',
        debtor: 'seatA',
        creditor: 'seatB',
        owes: 'response',
        outcomeBudgetMs: 1000,
      },
    }).state;
    state = applyCommand(state, {
      id: 'ob-a',
      type: 'obligation.create',
      actor: 'seatA',
      at: 0,
      payload: {
        obligationId: 'ob-a',
        itemId: 'item-a',
        debtor: 'seatA',
        creditor: 'seatB',
        owes: 'response',
        outcomeBudgetMs: 1000,
      },
    }).state;

    const stateBeforeTick1 = state;
    const tick1 = applyCommand(state, {
      id: 'tick-10000',
      type: 'clock.tick',
      actor: 'system',
      at: 10_000,
      payload: {},
    });
    state = tick1.state;

    const nonTickEvents = tick1.events.filter((e) => e.type !== 'clock.ticked');
    expect(nonTickEvents.map((e) => e.type)).toEqual([
      'obligation.closed',
      'obligation.closed',
      'item.closed',
      'item.closed',
    ]);
    expect(findEvents(nonTickEvents, 'obligation.closed').map((e) => e.payload.obligationId)).toEqual([
      'ob-a',
      'ob-z',
    ]);
    expect(findEvents(nonTickEvents, 'item.closed').map((e) => e.payload.itemId)).toEqual([
      'item-b',
      'item-c',
    ]);
    expect(getItem(state, 'item-a')?.status).toBe('open');
    expect(getItem(state, 'item-a')?.lastActivityAt).toBe(10_000);

    const tick2 = applyCommand(state, {
      id: 'tick-10000-again',
      type: 'clock.tick',
      actor: 'system',
      at: 10_000,
      payload: {},
    });
    expect(tick2.events).toEqual([]);

    expect(
      rejectCommand(state, {
        id: 'tick-back',
        type: 'clock.tick',
        actor: 'system',
        at: 9_999,
        payload: {},
      }).code,
    ).toBe('invalid_state');

    const replayed = tick1.events.reduce(
      (acc, ev) => evolve(acc, JSON.parse(JSON.stringify(ev)) as Event),
      stateBeforeTick1,
    );
    expect(replayed).toStrictEqual(state);
  });
});
