import { describe, expect, it } from 'vitest';
import {
  getItem,
  getObligation,
  initialState,
  itemProgress,
  type Command,
} from '../src/index.js';
import { applyCommand, DEFAULT_POLICY_PARAMS, rejectCommand, setupBaseState } from './helpers.js';

describe('Item commands, itemProgress, and auto-archiving', () => {
  it('covers item.open positive and negative rules', () => {
    let state = setupBaseState();

    const openedDefault = applyCommand(state, {
      id: 'open-1',
      type: 'item.open',
      actor: 'seatA',
      at: 10,
      payload: { itemId: 'item1', title: 'First item', signals: ['sig-1'] },
    });
    state = openedDefault.state;
    expect(getItem(state, 'item1')?.responsible).toBe('triage1');
    expect(getItem(state, 'item1')?.rev).toBe(1);

    state = applyCommand(state, {
      id: 'open-2',
      type: 'item.open',
      actor: 'system',
      at: 11,
      payload: { itemId: 'item2', title: 'Second item', responsible: 'seatA', continues: 'item1' },
    }).state;
    expect(getItem(state, 'item2')?.responsible).toBe('seatA');
    expect(getItem(state, 'item2')?.continues).toBe('item1');

    expect(
      rejectCommand(state, {
        id: 'open-ext',
        type: 'item.open',
        actor: 'seatA',
        at: 12,
        payload: { itemId: 'item3', title: 'Bad resp', responsible: 'ext1' },
      }).code,
    ).toBe('invalid_state');

    expect(
      rejectCommand(state, {
        id: 'open-dup',
        type: 'item.open',
        actor: 'seatA',
        at: 13,
        payload: { itemId: 'item1', title: 'Dup' },
      }).code,
    ).toBe('already_exists');

    expect(
      rejectCommand(state, {
        id: 'open-no-cont',
        type: 'item.open',
        actor: 'seatA',
        at: 14,
        payload: { itemId: 'item4', title: 'Missing cont', continues: 'nope' },
      }).code,
    ).toBe('not_found');

    let noTriageState = initialState();
    noTriageState = applyCommand(noTriageState, {
      id: 'p',
      type: 'policy.apply',
      actor: 'system',
      at: 0,
      payload: { version: 'v1', params: DEFAULT_POLICY_PARAMS },
    }).state;
    noTriageState = applyCommand(noTriageState, {
      id: 'reg',
      type: 'party.register',
      actor: 'system',
      at: 0,
      payload: { partyId: 'onlySeat', kind: 'seat', roles: [] },
    }).state;
    expect(
      rejectCommand(noTriageState, {
        id: 'open-no-triage',
        type: 'item.open',
        actor: 'onlySeat',
        at: 1,
        payload: { itemId: 'i1', title: 'No triage' },
      }).code,
    ).toBe('invalid_state');
  });

  it('covers item.attachSignal positive (including on closed item) and negative cases', () => {
    let state = setupBaseState();
    state = applyCommand(state, {
      id: 'o1',
      type: 'item.open',
      actor: 'seatA',
      at: 10,
      payload: { itemId: 'item1', title: 'Item 1', responsible: 'seatA', signals: ['sig-1'] },
    }).state;

    state = applyCommand(state, {
      id: 'o2',
      type: 'item.open',
      actor: 'seatB',
      at: 11,
      payload: { itemId: 'item2', title: 'Item 2', responsible: 'seatB' },
    }).state;
    state = applyCommand(state, {
      id: 'as-other',
      type: 'item.attachSignal',
      actor: 'seatB',
      expectedRev: 1,
      at: 12,
      payload: { itemId: 'item2', signal: 'sig-1' },
    }).state;
    expect(getItem(state, 'item2')?.signals).toEqual(['sig-1']);

    expect(
      rejectCommand(state, {
        id: 'as-dup',
        type: 'item.attachSignal',
        actor: 'seatA',
        expectedRev: 1,
        at: 13,
        payload: { itemId: 'item1', signal: 'sig-1' },
      }).code,
    ).toBe('already_exists');

    expect(
      rejectCommand(state, {
        id: 'as-stale',
        type: 'item.attachSignal',
        actor: 'seatB',
        expectedRev: 1,
        at: 14,
        payload: { itemId: 'item2', signal: 'sig-2' },
      }).code,
    ).toBe('stale');

    state = applyCommand(state, {
      id: 'close-1',
      type: 'item.close',
      actor: 'seatA',
      expectedRev: 1,
      at: 20,
      payload: { itemId: 'item1' },
    }).state;
    state = applyCommand(state, {
      id: 'as-closed',
      type: 'item.attachSignal',
      actor: 'seatB',
      expectedRev: 2,
      at: 25,
      payload: { itemId: 'item1', signal: 'sig-after-close' },
    }).state;
    expect(getItem(state, 'item1')?.signals).toEqual(['sig-1', 'sig-after-close']);
  });

  it('covers item.handOff positive and negative cases including duplicate ackObligationId (F1)', () => {
    let state = setupBaseState();
    state = applyCommand(state, {
      id: 'o1',
      type: 'item.open',
      actor: 'seatA',
      at: 10,
      payload: { itemId: 'item1', title: 'Handoff test', responsible: 'seatA' },
    }).state;

    expect(
      rejectCommand(state, {
        id: 'ho-forbid',
        type: 'item.handOff',
        actor: 'seatB',
        expectedRev: 1,
        at: 15,
        payload: { itemId: 'item1', to: 'seatB', ackObligationId: 'ack1' },
      }).code,
    ).toBe('forbidden');

    expect(
      rejectCommand(state, {
        id: 'ho-ext',
        type: 'item.handOff',
        actor: 'seatA',
        expectedRev: 1,
        at: 15,
        payload: { itemId: 'item1', to: 'ext1', ackObligationId: 'ack1' },
      }).code,
    ).toBe('invalid_state');

    const handed = applyCommand(state, {
      id: 'ho-ok',
      type: 'item.handOff',
      actor: 'seatA',
      expectedRev: 1,
      at: 20,
      payload: { itemId: 'item1', to: 'seatB', ackObligationId: 'ack1' },
    });
    state = handed.state;
    expect(getItem(state, 'item1')?.responsible).toBe('seatB');
    expect(getObligation(state, 'ack1')).toMatchObject({
      debtor: 'seatB',
      creditor: 'seatA',
      owes: 'handover_ack',
      status: 'open',
      claimWindowMs: DEFAULT_POLICY_PARAMS.defaultClaimWindowMs,
    });
    expect(itemProgress(state, 'item1')).toEqual({
      phase: 'active',
      waitingOn: ['seatB'],
      openObligations: ['ack1'],
    });

    // F1: reusing existing ackObligationId on handOff returns already_exists
    expect(
      rejectCommand(state, {
        id: 'ho-dup-ack',
        type: 'item.handOff',
        actor: 'seatB',
        expectedRev: 2,
        at: 25,
        payload: { itemId: 'item1', to: 'seatA', ackObligationId: 'ack1' },
      }).code,
    ).toBe('already_exists');
  });

  it('covers item.pin and item.unpin positive, negative, stale, and auto-archive prevention', () => {
    let state = setupBaseState();
    state = applyCommand(state, {
      id: 'o1',
      type: 'item.open',
      actor: 'seatA',
      at: 100,
      payload: { itemId: 'item1', title: 'Pinned', responsible: 'seatA' },
    }).state;

    expect(
      rejectCommand(state, {
        id: 'pin-forbid',
        type: 'item.pin',
        actor: 'seatB',
        expectedRev: 1,
        at: 110,
        payload: { itemId: 'item1' },
      }).code,
    ).toBe('forbidden');

    state = applyCommand(state, {
      id: 'pin-ok',
      type: 'item.pin',
      actor: 'seatA',
      expectedRev: 1,
      at: 120,
      payload: { itemId: 'item1' },
    }).state;
    expect(getItem(state, 'item1')?.pinned).toBe(true);

    expect(
      rejectCommand(state, {
        id: 'pin-twice',
        type: 'item.pin',
        actor: 'seatA',
        expectedRev: 2,
        at: 130,
        payload: { itemId: 'item1' },
      }).code,
    ).toBe('invalid_state');

    state = applyCommand(state, {
      id: 'tick-1',
      type: 'clock.tick',
      actor: 'system',
      at: 50_000,
      payload: {},
    }).state;
    expect(getItem(state, 'item1')?.status).toBe('open');

    // Stale unpin rejected
    expect(
      rejectCommand(state, {
        id: 'unpin-stale',
        type: 'item.unpin',
        actor: 'owner1',
        expectedRev: 1,
        at: 50_050,
        payload: { itemId: 'item1' },
      }).code,
    ).toBe('stale');

    state = applyCommand(state, {
      id: 'unpin-ok',
      type: 'item.unpin',
      actor: 'owner1',
      expectedRev: 2,
      at: 50_100,
      payload: { itemId: 'item1' },
    }).state;
    expect(getItem(state, 'item1')?.pinned).toBe(false);

    expect(
      rejectCommand(state, {
        id: 'unpin-twice',
        type: 'item.unpin',
        actor: 'seatA',
        expectedRev: 3,
        at: 50_200,
        payload: { itemId: 'item1' },
      }).code,
    ).toBe('invalid_state');

    state = applyCommand(state, {
      id: 'tick-2',
      type: 'clock.tick',
      actor: 'system',
      at: 50_100 + DEFAULT_POLICY_PARAMS.archiveAfterMs,
      payload: {},
    }).state;
    expect(getItem(state, 'item1')?.status).toBe('closed');
    expect(getItem(state, 'item1')?.closure?.kind).toBe('auto');
  });

  it('closes all open obligations including descendants as terminated when terminateOpen is true (Spec v2 3.2)', () => {
    let state = setupBaseState();
    state = applyCommand(state, {
      id: 'o1',
      type: 'item.open',
      actor: 'seatA',
      at: 100,
      payload: { itemId: 'item1', title: 'Close test', responsible: 'seatA' },
    }).state;

    state = applyCommand(state, {
      id: 'ob-p',
      type: 'obligation.create',
      actor: 'seatA',
      at: 100,
      payload: {
        obligationId: 'ob-p',
        itemId: 'item1',
        debtor: 'seatA',
        creditor: 'seatB',
        owes: 'result',
      },
    }).state;
    state = applyCommand(state, {
      id: 'ob-c',
      type: 'obligation.create',
      actor: 'seatA',
      at: 100,
      payload: {
        obligationId: 'ob-c',
        itemId: 'item1',
        debtor: 'temp1',
        creditor: 'seatA',
        owes: 'clarification',
        parent: 'ob-p',
      },
    }).state;

    const closeBlocked = rejectCommand(state, {
      id: 'close-blocked',
      type: 'item.close',
      actor: 'seatA',
      expectedRev: 1,
      at: 200,
      payload: { itemId: 'item1' },
    });
    expect(closeBlocked.code).toBe('invalid_state');
    expect(closeBlocked.details).toEqual({ openObligations: ['ob-c', 'ob-p'] });

    expect(
      rejectCommand(state, {
        id: 'close-term-forbid',
        type: 'item.close',
        actor: 'seatA',
        expectedRev: 1,
        at: 200,
        payload: { itemId: 'item1', terminateOpen: true },
      }).code,
    ).toBe('forbidden');

    const closed = applyCommand(state, {
      id: 'close-term-ok',
      type: 'item.close',
      actor: 'owner1',
      expectedRev: 1,
      at: 250,
      payload: { itemId: 'item1', reason: 'done by owner', terminateOpen: true },
    });
    state = closed.state;
    expect(getObligation(state, 'ob-p')?.outcome).toEqual({ kind: 'terminated', by: 'owner1' });
    expect(getObligation(state, 'ob-c')?.outcome).toEqual({ kind: 'terminated', by: 'owner1' });
    expect(itemProgress(state, 'item1')).toEqual({
      phase: 'closed',
      waitingOn: [],
      openObligations: [],
    });

    state = applyCommand(state, {
      id: 'reopen-ok',
      type: 'item.reopen',
      actor: 'seatB',
      expectedRev: 2,
      at: 250 + DEFAULT_POLICY_PARAMS.reopenWindowMs,
      payload: { itemId: 'item1' },
    }).state;
    expect(getItem(state, 'item1')?.status).toBe('open');
    expect(getItem(state, 'item1')?.closure).toBeUndefined();
    expect(itemProgress(state, 'item1').phase).toBe('quiescent');

    const reopenOpenCmd: Command = {
      id: 'reopen-open',
      type: 'item.reopen',
      actor: 'seatB',
      expectedRev: 3,
      at: 6000,
      payload: { itemId: 'item1' },
    };
    expect(rejectCommand(state, reopenOpenCmd).code).toBe('invalid_state');

    state = applyCommand(state, {
      id: 'close-2',
      type: 'item.close',
      actor: 'seatA',
      expectedRev: 3,
      at: 6000,
      payload: { itemId: 'item1' },
    }).state;
    expect(
      rejectCommand(state, {
        id: 'reopen-late',
        type: 'item.reopen',
        actor: 'seatA',
        expectedRev: 4,
        at: 6000 + DEFAULT_POLICY_PARAMS.reopenWindowMs + 1,
        payload: { itemId: 'item1' },
      }).code,
    ).toBe('invalid_state');
  });

  it('refreshes lastActivityAt on item.reopen so auto-archive measures from reopen time (E36)', () => {
    let state = setupBaseState();
    state = applyCommand(state, {
      id: 'o1',
      type: 'item.open',
      actor: 'seatA',
      at: 0,
      payload: { itemId: 'item1', title: 'Reopen activity', responsible: 'seatA' },
    }).state;
    state = applyCommand(state, {
      id: 'c1',
      type: 'item.close',
      actor: 'seatA',
      expectedRev: 1,
      at: 0,
      payload: { itemId: 'item1' },
    }).state;
    state = applyCommand(state, {
      id: 'r1',
      type: 'item.reopen',
      actor: 'seatA',
      expectedRev: 2,
      at: 4_000,
      payload: { itemId: 'item1' },
    }).state;
    expect(getItem(state, 'item1')?.lastActivityAt).toBe(4_000);

    // At 10_000 (10s since open/close, only 6s since reopen), item MUST stay open
    state = applyCommand(state, {
      id: 't1',
      type: 'clock.tick',
      actor: 'system',
      at: 10_000,
      payload: {},
    }).state;
    expect(getItem(state, 'item1')?.status).toBe('open');

    // At 14_000 (4_000 + archiveAfterMs), item auto-archives
    state = applyCommand(state, {
      id: 't2',
      type: 'clock.tick',
      actor: 'system',
      at: 14_000,
      payload: {},
    }).state;
    expect(getItem(state, 'item1')?.status).toBe('closed');
    expect(getItem(state, 'item1')?.closure?.kind).toBe('auto');
  });
});
