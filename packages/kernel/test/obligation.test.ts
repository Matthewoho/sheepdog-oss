import { describe, expect, it } from 'vitest';
import {
  completionBasis,
  evolve,
  getObligation,
  getObligationHolders,
  isCompleted,
  itemProgress,
  type Event,
} from '../src/index.js';
import {
  applyCommand,
  DEFAULT_POLICY_PARAMS,
  findEvents,
  rejectCommand,
  setupBaseState,
} from './helpers.js';

function openDefaultItem(at = 0) {
  let state = setupBaseState();
  state = applyCommand(state, {
    id: 'open-item1',
    type: 'item.open',
    actor: 'seatA',
    at,
    payload: { itemId: 'item1', title: 'Main item', responsible: 'seatA' },
  }).state;
  return state;
}

describe('Obligation lifecycle, recursive holders, cascade, stopwatches, and completion basis', () => {
  it('covers obligation create, acknowledge, claim, dispute, assign, confirm, and closed rejection', () => {
    let state = openDefaultItem(0);

    expect(
      rejectCommand(state, {
        id: 'ob-forbid',
        type: 'obligation.create',
        actor: 'temp1',
        at: 10,
        payload: {
          obligationId: 'ob1',
          itemId: 'item1',
          debtor: 'seatA',
          creditor: 'seatB',
          owes: 'response',
        },
      }).code,
    ).toBe('forbidden');

    expect(
      rejectCommand(state, {
        id: 'ob-ext-remind',
        type: 'obligation.create',
        actor: 'seatA',
        at: 10,
        payload: {
          obligationId: 'ob1',
          itemId: 'item1',
          debtor: 'ext1',
          creditor: 'seatA',
          owes: 'response',
          outcomeBudgetMs: 1000,
          ladder: [{ afterMs: 100, action: 'remind_debtor' }],
        },
      }).code,
    ).toBe('invalid_state');

    state = applyCommand(state, {
      id: 'ob1-create',
      type: 'obligation.create',
      actor: 'seatA',
      at: 10,
      payload: {
        obligationId: 'ob1',
        itemId: 'item1',
        debtor: 'seatA',
        creditor: 'seatB',
        owes: 'result',
        responseBudgetMs: 100,
        outcomeBudgetMs: 500,
      },
    }).state;
    expect(getObligation(state, 'ob1')?.rev).toBe(1);

    expect(
      rejectCommand(state, {
        id: 'ack-forbid',
        type: 'obligation.acknowledge',
        actor: 'seatB',
        expectedRev: 1,
        at: 20,
        payload: { obligationId: 'ob1' },
      }).code,
    ).toBe('forbidden');

    state = applyCommand(state, {
      id: 'ack-ok',
      type: 'obligation.acknowledge',
      actor: 'seatA',
      expectedRev: 1,
      at: 20,
      payload: { obligationId: 'ob1' },
    }).state;
    expect(getObligation(state, 'ob1')?.respondedAt).toBe(20);
    expect(
      rejectCommand(state, {
        id: 'ack-again',
        type: 'obligation.acknowledge',
        actor: 'seatA',
        expectedRev: 2,
        at: 25,
        payload: { obligationId: 'ob1' },
      }).code,
    ).toBe('invalid_state');

    expect(
      rejectCommand(state, {
        id: 'conf-early',
        type: 'obligation.confirm',
        actor: 'seatB',
        expectedRev: 2,
        at: 30,
        payload: { obligationId: 'ob1' },
      }).code,
    ).toBe('invalid_state');
    expect(
      rejectCommand(state, {
        id: 'disp-early',
        type: 'obligation.dispute',
        actor: 'seatB',
        expectedRev: 2,
        at: 30,
        payload: { obligationId: 'ob1', reason: 'not claimed yet' },
      }).code,
    ).toBe('invalid_state');

    expect(
      rejectCommand(state, {
        id: 'claim-bad-src1',
        type: 'obligation.claim',
        actor: 'seatA',
        expectedRev: 2,
        at: 30,
        payload: { obligationId: 'ob1', source: 'inferred' },
      }).code,
    ).toBe('forbidden');
    expect(
      rejectCommand(state, {
        id: 'claim-bad-src2',
        type: 'obligation.claim',
        actor: 'system',
        at: 30,
        payload: { obligationId: 'ob1', source: 'debtor' },
      }).code,
    ).toBe('forbidden');

    state = applyCommand(state, {
      id: 'claim-1',
      type: 'obligation.claim',
      actor: 'seatA',
      expectedRev: 2,
      at: 40,
      payload: { obligationId: 'ob1', source: 'debtor', note: 'sent' },
    }).state;
    expect(itemProgress(state, 'item1').waitingOn).toEqual(['seatB']);

    expect(
      rejectCommand(state, {
        id: 'claim-dup',
        type: 'obligation.claim',
        actor: 'system',
        at: 45,
        payload: { obligationId: 'ob1', source: 'inferred' },
      }).code,
    ).toBe('invalid_state');

    expect(
      rejectCommand(state, {
        id: 'disp-forbid',
        type: 'obligation.dispute',
        actor: 'seatA',
        expectedRev: 3,
        at: 50,
        payload: { obligationId: 'ob1', reason: 'self' },
      }).code,
    ).toBe('forbidden');

    state = applyCommand(state, {
      id: 'disp-ok',
      type: 'obligation.dispute',
      actor: 'seatB',
      expectedRev: 3,
      at: 55,
      payload: { obligationId: 'ob1', reason: 'missing details' },
    }).state;
    expect(getObligation(state, 'ob1')?.status).toBe('open');
    expect(getObligation(state, 'ob1')?.claimedAt).toBeUndefined();

    expect(
      rejectCommand(state, {
        id: 'assign-forbid',
        type: 'obligation.assign',
        actor: 'seatA',
        expectedRev: 4,
        at: 60,
        payload: { obligationId: 'ob1', to: 'triage1' },
      }).code,
    ).toBe('forbidden');
    state = applyCommand(state, {
      id: 'assign-ok',
      type: 'obligation.assign',
      actor: 'seatB',
      expectedRev: 4,
      at: 60,
      payload: { obligationId: 'ob1', to: 'triage1' },
    }).state;
    expect(getObligation(state, 'ob1')?.creditor).toBe('triage1');

    state = applyCommand(state, {
      id: 'claim-inferred',
      type: 'obligation.claim',
      actor: 'system',
      at: 70,
      payload: { obligationId: 'ob1', source: 'inferred' },
    }).state;
    expect(
      rejectCommand(state, {
        id: 'confirm-forbid',
        type: 'obligation.confirm',
        actor: 'seatB',
        expectedRev: 6,
        at: 75,
        payload: { obligationId: 'ob1' },
      }).code,
    ).toBe('forbidden');
    state = applyCommand(state, {
      id: 'confirm-ok',
      type: 'obligation.confirm',
      actor: 'triage1',
      expectedRev: 6,
      at: 80,
      payload: { obligationId: 'ob1' },
    }).state;
    const ob1 = getObligation(state, 'ob1')!;
    expect(ob1.status).toBe('closed');
    expect(ob1.outcome).toEqual({ kind: 'confirmed', by: 'triage1' });
    expect(isCompleted(ob1)).toBe(true);
    expect(completionBasis(ob1)).toBe('confirmed');

    expect(
      rejectCommand(state, {
        id: 'closed-withdraw',
        type: 'obligation.withdraw',
        actor: 'triage1',
        expectedRev: 7,
        at: 90,
        payload: { obligationId: 'ob1' },
      }).code,
    ).toBe('invalid_state');
  });

  it('rejects parent from another item or already closed parent (F12)', () => {
    let state = openDefaultItem(0);
    state = applyCommand(state, {
      id: 'open-item2',
      type: 'item.open',
      actor: 'seatB',
      at: 0,
      payload: { itemId: 'item2', title: 'Other item', responsible: 'seatB' },
    }).state;
    state = applyCommand(state, {
      id: 'ob-in-1',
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
      id: 'ob-closed-1',
      type: 'obligation.create',
      actor: 'seatA',
      at: 10,
      payload: {
        obligationId: 'obClosed',
        itemId: 'item1',
        debtor: 'seatA',
        creditor: 'seatB',
        owes: 'result',
      },
    }).state;
    state = applyCommand(state, {
      id: 'settle-obClosed',
      type: 'obligation.settle',
      actor: 'system',
      at: 11,
      payload: {
        obligationId: 'obClosed',
        evidence: { kind: 'click', ref: 'done' },
      },
    }).state;

    expect(
      rejectCommand(state, {
        id: 'cross-item-parent',
        type: 'obligation.create',
        actor: 'seatB',
        at: 12,
        payload: {
          obligationId: 'ob2',
          itemId: 'item2',
          debtor: 'seatB',
          creditor: 'seatA',
          owes: 'response',
          parent: 'ob1',
        },
      }).code,
    ).toBe('invalid_state');

    expect(
      rejectCommand(state, {
        id: 'closed-parent',
        type: 'obligation.create',
        actor: 'seatA',
        at: 12,
        payload: {
          obligationId: 'ob3',
          itemId: 'item1',
          debtor: 'seatA',
          creditor: 'seatB',
          owes: 'response',
          parent: 'obClosed',
        },
      }).code,
    ).toBe('invalid_state');
  });

  it('enforces settle only by system, rejects settle on closed (E40), and covers withdraw/drop/terminate', () => {
    let state = openDefaultItem(0);

    for (const id of ['ob-settle', 'ob-withdraw', 'ob-drop', 'ob-term']) {
      state = applyCommand(state, {
        id: `create-${id}`,
        type: 'obligation.create',
        actor: 'owner1',
        at: 10,
        payload: {
          obligationId: id,
          itemId: 'item1',
          debtor: 'seatA',
          creditor: 'seatB',
          owes: 'decision',
        },
      }).state;
    }

    for (const partyActor of ['owner1', 'seatB', 'seatA']) {
      expect(
        rejectCommand(state, {
          id: `settle-forbid-${partyActor}`,
          type: 'obligation.settle',
          actor: partyActor,
          expectedRev: 1,
          at: 20,
          payload: {
            obligationId: 'ob-settle',
            evidence: { kind: 'click', ref: 'btn-1' },
          },
        }).code,
      ).toBe('forbidden');
    }

    state = applyCommand(state, {
      id: 'settle-ok',
      type: 'obligation.settle',
      actor: 'system',
      at: 21,
      payload: {
        obligationId: 'ob-settle',
        evidence: { kind: 'outbound_record', ref: 'msg-42' },
      },
    }).state;
    const settled = getObligation(state, 'ob-settle')!;
    expect(settled.outcome).toEqual({
      kind: 'verified',
      evidence: { kind: 'outbound_record', ref: 'msg-42' },
    });
    expect(isCompleted(settled)).toBe(true);
    expect(completionBasis(settled)).toBe('verified');

    // E40: settle on an already-closed obligation must be rejected with invalid_state
    expect(
      rejectCommand(state, {
        id: 'settle-closed',
        type: 'obligation.settle',
        actor: 'system',
        at: 22,
        payload: {
          obligationId: 'ob-settle',
          evidence: { kind: 'click', ref: 'late' },
        },
      }).code,
    ).toBe('invalid_state');

    expect(
      rejectCommand(state, {
        id: 'withdraw-owner',
        type: 'obligation.withdraw',
        actor: 'owner1',
        expectedRev: 1,
        at: 22,
        payload: { obligationId: 'ob-withdraw' },
      }).code,
    ).toBe('forbidden');
    state = applyCommand(state, {
      id: 'withdraw-ok',
      type: 'obligation.withdraw',
      actor: 'seatB',
      expectedRev: 1,
      at: 23,
      payload: { obligationId: 'ob-withdraw' },
    }).state;
    expect(getObligation(state, 'ob-withdraw')?.outcome).toEqual({
      kind: 'withdrawn',
      cause: 'creditor',
    });

    expect(
      rejectCommand(state, {
        id: 'drop-blank',
        type: 'obligation.drop',
        actor: 'seatA',
        expectedRev: 1,
        at: 24,
        payload: { obligationId: 'ob-drop', reason: '   ' },
      }).code,
    ).toBe('invalid_payload');
    expect(
      rejectCommand(state, {
        id: 'drop-forbid',
        type: 'obligation.drop',
        actor: 'seatB',
        expectedRev: 1,
        at: 24,
        payload: { obligationId: 'ob-drop', reason: 'not needed' },
      }).code,
    ).toBe('forbidden');
    state = applyCommand(state, {
      id: 'drop-ok',
      type: 'obligation.drop',
      actor: 'seatA',
      expectedRev: 1,
      at: 25,
      payload: { obligationId: 'ob-drop', reason: 'superseded' },
    }).state;
    expect(getObligation(state, 'ob-drop')?.outcome).toEqual({
      kind: 'dropped',
      reason: 'superseded',
    });
    expect(isCompleted(getObligation(state, 'ob-drop')!)).toBe(false);
    expect(completionBasis(getObligation(state, 'ob-drop')!)).toBeNull();

    expect(
      rejectCommand(state, {
        id: 'term-forbid',
        type: 'obligation.terminate',
        actor: 'seatB',
        expectedRev: 1,
        at: 26,
        payload: { obligationId: 'ob-term' },
      }).code,
    ).toBe('forbidden');
    state = applyCommand(state, {
      id: 'term-ok',
      type: 'obligation.terminate',
      actor: 'owner1',
      expectedRev: 1,
      at: 27,
      payload: { obligationId: 'ob-term' },
    }).state;
    expect(getObligation(state, 'ob-term')?.outcome).toEqual({
      kind: 'terminated',
      by: 'owner1',
    });
  });

  it('cascades parent_closed to multi-level descendants when parent obligation closes', () => {
    let state = openDefaultItem(0);
    state = applyCommand(state, {
      id: 'c-root',
      type: 'obligation.create',
      actor: 'seatA',
      at: 10,
      payload: {
        obligationId: 'root',
        itemId: 'item1',
        debtor: 'seatA',
        creditor: 'seatB',
        owes: 'result',
      },
    }).state;
    state = applyCommand(state, {
      id: 'c-child',
      type: 'obligation.create',
      actor: 'seatA',
      at: 10,
      payload: {
        obligationId: 'child',
        itemId: 'item1',
        debtor: 'temp1',
        creditor: 'seatA',
        owes: 'clarification',
        parent: 'root',
      },
    }).state;
    state = applyCommand(state, {
      id: 'c-grand',
      type: 'obligation.create',
      actor: 'temp1',
      at: 10,
      payload: {
        obligationId: 'grand',
        itemId: 'item1',
        debtor: 'ext1',
        creditor: 'temp1',
        owes: 'response',
        parent: 'child',
      },
    }).state;

    expect(itemProgress(state, 'item1').waitingOn).toEqual(['ext1']);

    const res = applyCommand(state, {
      id: 'close-root',
      type: 'obligation.withdraw',
      actor: 'seatB',
      expectedRev: 1,
      at: 20,
      payload: { obligationId: 'root' },
    });
    state = res.state;
    expect(findEvents(res.events, 'obligation.closed').map((e) => e.payload)).toEqual([
      { obligationId: 'root', outcome: { kind: 'withdrawn', cause: 'creditor' } },
      { obligationId: 'child', outcome: { kind: 'withdrawn', cause: 'parent_closed' } },
      { obligationId: 'grand', outcome: { kind: 'withdrawn', cause: 'parent_closed' } },
    ]);
    expect(getObligation(state, 'child')?.status).toBe('closed');
    expect(getObligation(state, 'grand')?.status).toBe('closed');
    expect(itemProgress(state, 'item1').phase).toBe('quiescent');
  });

  it('implements recursive holders(X) for A(a)->B(a)->C(c) and stops A and B stopwatches (Spec v2 4.4)', () => {
    let state = openDefaultItem(0);

    state = applyCommand(state, {
      id: 'c-A',
      type: 'obligation.create',
      actor: 'seatA',
      at: 0,
      payload: {
        obligationId: 'obA',
        itemId: 'item1',
        debtor: 'seatA',
        creditor: 'seatB',
        owes: 'result',
        outcomeBudgetMs: 100,
      },
    }).state;
    state = applyCommand(state, {
      id: 'c-B',
      type: 'obligation.create',
      actor: 'seatA',
      at: 0,
      payload: {
        obligationId: 'obB',
        itemId: 'item1',
        debtor: 'seatA',
        creditor: 'owner1',
        owes: 'decision',
        parent: 'obA',
        outcomeBudgetMs: 100,
      },
    }).state;
    state = applyCommand(state, {
      id: 'c-C',
      type: 'obligation.create',
      actor: 'seatA',
      at: 0,
      payload: {
        obligationId: 'obC',
        itemId: 'item1',
        debtor: 'temp1',
        creditor: 'seatA',
        owes: 'clarification',
        parent: 'obB',
        outcomeBudgetMs: 500,
      },
    }).state;

    // All three have holders = ['temp1'], so A and B stopwatches MUST be paused and only C runs!
    expect(getObligationHolders(state, 'obA')).toEqual(['temp1']);
    expect(getObligationHolders(state, 'obB')).toEqual(['temp1']);
    expect(getObligationHolders(state, 'obC')).toEqual(['temp1']);
    expect(itemProgress(state, 'item1').waitingOn).toEqual(['temp1']);

    // Tick past A and B budgets (300ms > 100ms), before C budget (500ms) -> A & B MUST NOT expire!
    state = applyCommand(state, {
      id: 'tick-300',
      type: 'clock.tick',
      actor: 'system',
      at: 300,
      payload: {},
    }).state;
    expect(getObligation(state, 'obA')?.status).toBe('open');
    expect(getObligation(state, 'obB')?.status).toBe('open');

    // Claim C (creditor is seatA) -> holders(C) = [seatA], so holders(B) = [seatA], holders(A) = [seatA]
    // A and B stopwatches resume at 300 with 0 elapsed!
    state = applyCommand(state, {
      id: 'claim-C',
      type: 'obligation.claim',
      actor: 'temp1',
      expectedRev: 1,
      at: 300,
      payload: { obligationId: 'obC', source: 'debtor' },
    }).state;
    expect(getObligationHolders(state, 'obA')).toEqual(['seatA']);
    expect(getObligationHolders(state, 'obB')).toEqual(['seatA']);
    expect(itemProgress(state, 'item1').waitingOn).toEqual(['seatA']);

    // Tick at 399: A & B active = 99 < 100 -> stay open
    state = applyCommand(state, {
      id: 'tick-399',
      type: 'clock.tick',
      actor: 'system',
      at: 399,
      payload: {},
    }).state;
    expect(getObligation(state, 'obA')?.status).toBe('open');
    expect(getObligation(state, 'obB')?.status).toBe('open');

    // Tick at 400: A & B reach 100ms active -> expire (obA closes obB & obC)
    state = applyCommand(state, {
      id: 'tick-400',
      type: 'clock.tick',
      actor: 'system',
      at: 400,
      payload: {},
    }).state;
    expect(getObligation(state, 'obA')?.outcome).toEqual({ kind: 'expired' });
  });

  it('handles obligation.delegate by debtor and triage (F4), duplicate ackObligationId (F1), and external guard', () => {
    let state = openDefaultItem(0);
    state = applyCommand(state, {
      id: 'c-ob1',
      type: 'obligation.create',
      actor: 'seatA',
      at: 10,
      payload: {
        obligationId: 'ob1',
        itemId: 'item1',
        debtor: 'seatA',
        creditor: 'seatB',
        owes: 'result',
        outcomeBudgetMs: 1000,
        ladder: [{ afterMs: 100, action: 'remind_debtor' }],
      },
    }).state;

    expect(
      rejectCommand(state, {
        id: 'del-ext',
        type: 'obligation.delegate',
        actor: 'seatA',
        expectedRev: 1,
        at: 20,
        payload: { obligationId: 'ob1', to: 'ext1', ackObligationId: 'ack-bad' },
      }).code,
    ).toBe('invalid_state');

    expect(
      rejectCommand(state, {
        id: 'del-forbid',
        type: 'obligation.delegate',
        actor: 'seatB',
        expectedRev: 1,
        at: 20,
        payload: { obligationId: 'ob1', to: 'temp1', ackObligationId: 'ack1' },
      }).code,
    ).toBe('forbidden');

    // F4: triage party (neither debtor nor creditor) CAN delegate
    state = applyCommand(state, {
      id: 'del-triage',
      type: 'obligation.delegate',
      actor: 'triage1',
      expectedRev: 1,
      at: 30,
      payload: { obligationId: 'ob1', to: 'temp1', ackObligationId: 'ack1' },
    }).state;
    expect(getObligation(state, 'ob1')?.debtor).toBe('temp1');
    expect(getObligation(state, 'ob1')?.respondedAt).toBe(30);
    expect(getObligation(state, 'ack1')).toMatchObject({
      parent: 'ob1',
      debtor: 'temp1',
      creditor: 'seatA',
      owes: 'handover_ack',
      claimWindowMs: DEFAULT_POLICY_PARAMS.defaultClaimWindowMs,
    });
    expect(itemProgress(state, 'item1').waitingOn).toEqual(['temp1']);

    // F1: duplicate ackObligationId on delegate returns already_exists
    expect(
      rejectCommand(state, {
        id: 'del-dup-ack',
        type: 'obligation.delegate',
        actor: 'temp1',
        expectedRev: 2,
        at: 35,
        payload: { obligationId: 'ob1', to: 'seatA', ackObligationId: 'ack1' },
      }).code,
    ).toBe('already_exists');
  });

  it('enforces exact inclusive endpoints on responseBudgetMs (F27), outcomeBudgetMs (F26), ladder steps (F28), default claimWindowMs (E3), and responseOverdue once (E7)', () => {
    let state = openDefaultItem(0);

    // 1. Default claimWindowMs from policy (E3): 3000ms
    state = applyCommand(state, {
      id: 'create-e3',
      type: 'obligation.create',
      actor: 'seatA',
      at: 0,
      payload: {
        obligationId: 'obE3',
        itemId: 'item1',
        debtor: 'seatA',
        creditor: 'seatB',
        owes: 'result',
      },
    }).state;
    expect(getObligation(state, 'obE3')?.claimWindowMs).toBe(DEFAULT_POLICY_PARAMS.defaultClaimWindowMs);

    state = applyCommand(state, {
      id: 'claim-e3',
      type: 'obligation.claim',
      actor: 'seatA',
      expectedRev: 1,
      at: 100,
      payload: { obligationId: 'obE3', source: 'debtor' },
    }).state;

    state = applyCommand(state, {
      id: 'tick-e3-before',
      type: 'clock.tick',
      actor: 'system',
      at: 3099,
      payload: {},
    }).state;
    expect(getObligation(state, 'obE3')?.status).toBe('claimed');

    state = applyCommand(state, {
      id: 'tick-e3-exact',
      type: 'clock.tick',
      actor: 'system',
      at: 3100,
      payload: {},
    }).state;
    const obE3 = getObligation(state, 'obE3')!;
    expect(obE3.outcome).toEqual({ kind: 'defaulted' });
    expect(isCompleted(obE3)).toBe(false);
    expect(completionBasis(obE3)).toBe('defaulted');

    // 2. responseOverdue exact endpoint (F27) and fires only once (E7)
    state = applyCommand(state, {
      id: 'create-resp',
      type: 'obligation.create',
      actor: 'seatA',
      at: 4000,
      payload: {
        obligationId: 'obResp',
        itemId: 'item1',
        debtor: 'seatA',
        creditor: 'seatB',
        owes: 'response',
        responseBudgetMs: 100,
      },
    }).state;
    const t4099 = applyCommand(state, {
      id: 'tick-4099',
      type: 'clock.tick',
      actor: 'system',
      at: 4099,
      payload: {},
    });
    state = t4099.state;
    expect(findEvents(t4099.events, 'obligation.responseOverdue')).toEqual([]);
    expect(getObligation(state, 'obResp')?.responseOverdue).toBe(false);

    const t4100 = applyCommand(state, {
      id: 'tick-4100',
      type: 'clock.tick',
      actor: 'system',
      at: 4100,
      payload: {},
    });
    state = t4100.state;
    expect(findEvents(t4100.events, 'obligation.responseOverdue')).toHaveLength(1);

    const t4500 = applyCommand(state, {
      id: 'tick-4500',
      type: 'clock.tick',
      actor: 'system',
      at: 4500,
      payload: {},
    });
    state = t4500.state;
    expect(findEvents(t4500.events, 'obligation.responseOverdue')).toEqual([]);

    // 3. Empty ladder outcomeBudgetMs exact endpoint (F26)
    state = applyCommand(state, {
      id: 'create-empty-ladder',
      type: 'obligation.create',
      actor: 'seatA',
      at: 5000,
      payload: {
        obligationId: 'obOut',
        itemId: 'item1',
        debtor: 'seatA',
        creditor: 'seatB',
        owes: 'result',
        outcomeBudgetMs: 1000,
        ladder: [],
      },
    }).state;
    state = applyCommand(state, {
      id: 'tick-5999',
      type: 'clock.tick',
      actor: 'system',
      at: 5999,
      payload: {},
    }).state;
    expect(getObligation(state, 'obOut')?.status).toBe('open');

    state = applyCommand(state, {
      id: 'tick-6000',
      type: 'clock.tick',
      actor: 'system',
      at: 6000,
      payload: {},
    }).state;
    expect(getObligation(state, 'obOut')?.outcome).toEqual({ kind: 'expired' });

    // 4. Ladder step exact endpoints (F28) + multi-step in one tick + active vs wall-clock expiry (F29)
    state = applyCommand(state, {
      id: 'create-ladder',
      type: 'obligation.create',
      actor: 'seatA',
      at: 7000,
      payload: {
        obligationId: 'obLad',
        itemId: 'item1',
        debtor: 'seatA',
        creditor: 'seatB',
        owes: 'result',
        outcomeBudgetMs: 300,
        ladder: [
          { afterMs: 50, action: 'remind_debtor' },
          { afterMs: 150, action: 'escalate', to: 'owner1' },
        ],
      },
    }).state;

    // 7349: 349ms active < 300 + 50 -> 0 duns
    const t7349 = applyCommand(state, {
      id: 'tick-7349',
      type: 'clock.tick',
      actor: 'system',
      at: 7349,
      payload: {},
    });
    state = t7349.state;
    expect(findEvents(t7349.events, 'obligation.dunned')).toEqual([]);

    // 7350: 350ms active === 300 + 50 -> step 0 dunned
    const t7350 = applyCommand(state, {
      id: 'tick-7350',
      type: 'clock.tick',
      actor: 'system',
      at: 7350,
      payload: {},
    });
    state = t7350.state;
    expect(findEvents(t7350.events, 'obligation.dunned').map((e) => e.payload)).toEqual([
      { obligationId: 'obLad', step: 0, action: 'remind_debtor', target: 'seatA' },
    ]);

    // 7449: 449ms active < 300 + 150 -> step 1 not fired yet
    const t7449 = applyCommand(state, {
      id: 'tick-7449',
      type: 'clock.tick',
      actor: 'system',
      at: 7449,
      payload: {},
    });
    state = t7449.state;
    expect(findEvents(t7449.events, 'obligation.dunned')).toEqual([]);

    // 7450: 450ms active === 300 + 150 -> step 1 dunned; still open until next tick
    const t7450 = applyCommand(state, {
      id: 'tick-7450',
      type: 'clock.tick',
      actor: 'system',
      at: 7450,
      payload: {},
    });
    state = t7450.state;
    expect(findEvents(t7450.events, 'obligation.dunned').map((e) => e.payload)).toEqual([
      { obligationId: 'obLad', step: 1, action: 'escalate', target: 'owner1' },
    ]);
    expect(getObligation(state, 'obLad')?.status).toBe('open');

    // Same-at repeat tick after last ladder step MUST return [] (E19 / K13)
    const t7450Repeat = applyCommand(state, {
      id: 'tick-7450-repeat',
      type: 'clock.tick',
      actor: 'system',
      at: 7450,
      payload: {},
    });
    expect(t7450Repeat.events).toEqual([]);

    // 7451: next tick -> obLad expires
    state = applyCommand(state, {
      id: 'tick-7451',
      type: 'clock.tick',
      actor: 'system',
      at: 7451,
      payload: {},
    }).state;
    expect(getObligation(state, 'obLad')?.outcome).toEqual({ kind: 'expired' });

    // F29: expiry checks active elapsed time, NOT wall clock (created at 8000, paused 8100..9000, outcomeBudget=300)
    state = applyCommand(state, {
      id: 'create-pause-exp',
      type: 'obligation.create',
      actor: 'seatA',
      at: 8000,
      payload: {
        obligationId: 'obPausedExp',
        itemId: 'item1',
        debtor: 'seatA',
        creditor: 'seatB',
        owes: 'result',
        outcomeBudgetMs: 300,
        ladder: [],
      },
    }).state;
    state = applyCommand(state, {
      id: 'claim-pause-exp',
      type: 'obligation.claim',
      actor: 'seatA',
      expectedRev: 1,
      at: 8100,
      payload: { obligationId: 'obPausedExp', source: 'debtor' },
    }).state;
    state = applyCommand(state, {
      id: 'disp-pause-exp',
      type: 'obligation.dispute',
      actor: 'seatB',
      expectedRev: 2,
      at: 9000,
      payload: { obligationId: 'obPausedExp', reason: 'resume at 9000' },
    }).state;

    // Wall time is 9199 (1199ms since creation >> 300ms), active is only 100 + 199 = 299ms -> stays open!
    state = applyCommand(state, {
      id: 'tick-9199',
      type: 'clock.tick',
      actor: 'system',
      at: 9199,
      payload: {},
    }).state;
    expect(getObligation(state, 'obPausedExp')?.status).toBe('open');

    // Active hits exact 300ms at 9200 -> expires!
    state = applyCommand(state, {
      id: 'tick-9200',
      type: 'clock.tick',
      actor: 'system',
      at: 9200,
      payload: {},
    }).state;
    expect(getObligation(state, 'obPausedExp')?.outcome).toEqual({ kind: 'expired' });
  });

  it('settles claimed child defaulting and unpausing earlier-ID parent within single clock.tick (K13)', () => {
    let state = openDefaultItem(0);

    // Parent '__proto__' (< 'toString') has 600ms outcomeBudgetMs, no ladder
    state = applyCommand(state, {
      id: 'c-parent',
      type: 'obligation.create',
      actor: 'temp1',
      at: 0,
      payload: {
        obligationId: '__proto__',
        itemId: 'item1',
        debtor: 'temp1',
        creditor: 'seatB',
        owes: 'result',
        outcomeBudgetMs: 600,
        ladder: [],
      },
    }).state;

    // Create child 'toString' with same debtor at 600ms, then claim it -> parent pauses with 600ms elapsedActiveMs
    state = applyCommand(state, {
      id: 'c-child',
      type: 'obligation.create',
      actor: 'temp1',
      at: 600,
      payload: {
        obligationId: 'toString',
        itemId: 'item1',
        debtor: 'temp1',
        creditor: 'seatA',
        owes: 'clarification',
        parent: '__proto__',
        claimWindowMs: 1000,
      },
    }).state;
    state = applyCommand(state, {
      id: 'claim-child',
      type: 'obligation.claim',
      actor: 'temp1',
      expectedRev: 1,
      at: 600,
      payload: { obligationId: 'toString', source: 'debtor' },
    }).state;
    expect(getObligation(state, '__proto__')?.stopwatchRunningSince).toBeNull();
    expect(getObligation(state, '__proto__')?.elapsedActiveMs).toBe(600);

    const beforeTick = state;
    const t1 = applyCommand(state, {
      id: 'tick-2000-1',
      type: 'clock.tick',
      actor: 'system',
      at: 2000,
      payload: {},
    });
    state = t1.state;

    const closedEvents = findEvents(t1.events, 'obligation.closed');
    expect(closedEvents.map((e) => e.payload.obligationId)).toEqual(['__proto__', 'toString']);
    expect(getObligation(state, 'toString')?.outcome).toEqual({ kind: 'defaulted' });
    expect(getObligation(state, '__proto__')?.outcome).toEqual({ kind: 'expired' });

    // Second tick at exact same timestamp returns [] (K13 fixed-point)
    const t2 = applyCommand(state, {
      id: 'tick-2000-2',
      type: 'clock.tick',
      actor: 'system',
      at: 2000,
      payload: {},
    });
    expect(t2.events).toEqual([]);

    // K3 replay matches live state
    const replayed = t1.events.reduce(
      (acc, ev) => evolve(acc, JSON.parse(JSON.stringify(ev)) as Event),
      beforeTick,
    );
    expect(replayed).toStrictEqual(state);
  });

  it('enforces maximum obligation tree depth of 32 layers on create and delegate (Spec v3 4.2)', () => {
    let state = openDefaultItem(0);

    // Build a 31-layer chain via obligation.create (root = layer 1 .. ob-31 = layer 31)
    for (let layer = 1; layer <= 31; layer += 1) {
      state = applyCommand(state, {
        id: `c-depth-${String(layer)}`,
        type: 'obligation.create',
        actor: 'seatA',
        at: layer,
        payload: {
          obligationId: `ob-${String(layer)}`,
          itemId: 'item1',
          debtor: 'seatA',
          creditor: 'seatB',
          owes: 'result',
          ...(layer > 1 ? { parent: `ob-${String(layer - 1)}` } : {}),
        },
      }).state;
    }

    // Layer 32 via obligation.create succeeds
    state = applyCommand(state, {
      id: 'c-depth-32-create',
      type: 'obligation.create',
      actor: 'seatA',
      at: 32,
      payload: {
        obligationId: 'ob-32-create',
        itemId: 'item1',
        debtor: 'seatA',
        creditor: 'seatB',
        owes: 'result',
        parent: 'ob-31',
      },
    }).state;
    expect(getObligation(state, 'ob-32-create')?.parent).toBe('ob-31');

    // Layer 32 via obligation.delegate on layer 31 also succeeds
    state = applyCommand(state, {
      id: 'del-depth-31',
      type: 'obligation.delegate',
      actor: 'seatA',
      expectedRev: 1,
      at: 33,
      payload: {
        obligationId: 'ob-31',
        to: 'temp1',
        ackObligationId: 'ob-32-delegate',
      },
    }).state;
    expect(getObligation(state, 'ob-32-delegate')?.parent).toBe('ob-31');

    // Layer 33 via obligation.create is rejected with invalid_state
    expect(
      rejectCommand(state, {
        id: 'c-depth-33-bad',
        type: 'obligation.create',
        actor: 'seatA',
        at: 34,
        payload: {
          obligationId: 'ob-33',
          itemId: 'item1',
          debtor: 'seatA',
          creditor: 'seatB',
          owes: 'result',
          parent: 'ob-32-create',
        },
      }).code,
    ).toBe('invalid_state');

    // Delegating a layer-32 obligation (whose handover_ack would be layer 33) is rejected with invalid_state
    expect(
      rejectCommand(state, {
        id: 'del-depth-32-bad',
        type: 'obligation.delegate',
        actor: 'seatA',
        expectedRev: 1,
        at: 35,
        payload: {
          obligationId: 'ob-32-create',
          to: 'temp1',
          ackObligationId: 'ob-33-ack',
        },
      }).code,
    ).toBe('invalid_state');

    // Non-branching commands (acknowledge, claim, confirm) still work at layer 32
    state = applyCommand(state, {
      id: 'ack-depth-32',
      type: 'obligation.acknowledge',
      actor: 'seatA',
      expectedRev: 1,
      at: 36,
      payload: { obligationId: 'ob-32-create' },
    }).state;
    expect(getObligation(state, 'ob-32-create')?.respondedAt).toBe(36);
  });

  it('does not emit responseOverdue, dunned, or expired while stopwatch is paused even when active elapsed already exceeded budgets (Spec v3 4.5)', () => {
    let state = openDefaultItem(0);

    // obPostLadExp: created at 0, dunned at 150 -> lastDunnedAt=150, ready to expire on active tick > 150
    state = applyCommand(state, {
      id: 'c-post-lad',
      type: 'obligation.create',
      actor: 'seatA',
      at: 0,
      payload: {
        obligationId: 'obPostLadExp',
        itemId: 'item1',
        debtor: 'seatA',
        creditor: 'seatB',
        owes: 'result',
        outcomeBudgetMs: 100,
        ladder: [{ afterMs: 0, action: 'remind_debtor' }],
      },
    }).state;
    state = applyCommand(state, {
      id: 'tick-150',
      type: 'clock.tick',
      actor: 'system',
      at: 150,
      payload: {},
    }).state;
    expect(getObligation(state, 'obPostLadExp')?.dunnedSteps).toBe(1);

    // obDun and obEmptyExp: created at 200; by at=500 activeElapsed is 300ms (>= 100, 200, 250)
    state = applyCommand(state, {
      id: 'c-dun',
      type: 'obligation.create',
      actor: 'seatA',
      at: 200,
      payload: {
        obligationId: 'obDun',
        itemId: 'item1',
        debtor: 'seatA',
        creditor: 'seatB',
        owes: 'result',
        responseBudgetMs: 100,
        outcomeBudgetMs: 200,
        ladder: [{ afterMs: 50, action: 'remind_debtor' }],
      },
    }).state;
    state = applyCommand(state, {
      id: 'c-empty-exp',
      type: 'obligation.create',
      actor: 'seatA',
      at: 200,
      payload: {
        obligationId: 'obEmptyExp',
        itemId: 'item1',
        debtor: 'seatA',
        creditor: 'seatB',
        owes: 'result',
        outcomeBudgetMs: 200,
        ladder: [],
      },
    }).state;

    // Attach open child obligations under temp1 at at=500 -> pauses all three parents while already overdue
    for (const [childId, parentId] of [
      ['childPostLad', 'obPostLadExp'],
      ['childDun', 'obDun'],
      ['childEmptyExp', 'obEmptyExp'],
    ] as const) {
      state = applyCommand(state, {
        id: `c-${childId}`,
        type: 'obligation.create',
        actor: 'seatA',
        at: 500,
        payload: {
          obligationId: childId,
          itemId: 'item1',
          debtor: 'temp1',
          creditor: 'seatA',
          owes: 'clarification',
          parent: parentId,
        },
      }).state;
      expect(getObligation(state, parentId)?.stopwatchRunningSince).toBeNull();
    }

    // Tick at at=600 while paused -> MUST NOT emit responseOverdue, dunned, or closed
    const pausedTick = applyCommand(state, {
      id: 'tick-600-paused',
      type: 'clock.tick',
      actor: 'system',
      at: 600,
      payload: {},
    });
    state = pausedTick.state;
    expect(findEvents(pausedTick.events, 'obligation.responseOverdue')).toEqual([]);
    expect(findEvents(pausedTick.events, 'obligation.dunned')).toEqual([]);
    expect(findEvents(pausedTick.events, 'obligation.closed')).toEqual([]);
    expect(getObligation(state, 'obDun')?.status).toBe('open');
    expect(getObligation(state, 'obEmptyExp')?.status).toBe('open');
    expect(getObligation(state, 'obPostLadExp')?.status).toBe('open');

    // Settle all three children at at=650 -> parents resume stopwatches
    for (const childId of ['childPostLad', 'childDun', 'childEmptyExp'] as const) {
      state = applyCommand(state, {
        id: `settle-${childId}`,
        type: 'obligation.settle',
        actor: 'system',
        at: 650,
        payload: {
          obligationId: childId,
          evidence: { kind: 'click', ref: 'done' },
        },
      }).state;
    }

    // Next tick at at=650 emits responseOverdue & dunned for obDun, and expired for obEmptyExp & obPostLadExp
    const resumedTick = applyCommand(state, {
      id: 'tick-650-resumed',
      type: 'clock.tick',
      actor: 'system',
      at: 650,
      payload: {},
    });
    state = resumedTick.state;
    expect(
      findEvents(resumedTick.events, 'obligation.responseOverdue').map((e) => e.payload.obligationId),
    ).toEqual(['obDun']);
    expect(findEvents(resumedTick.events, 'obligation.dunned').map((e) => e.payload)).toEqual([
      { obligationId: 'obDun', step: 0, action: 'remind_debtor', target: 'seatA' },
    ]);
    expect(getObligation(state, 'obEmptyExp')?.outcome).toEqual({ kind: 'expired' });
    expect(getObligation(state, 'obPostLadExp')?.outcome).toEqual({ kind: 'expired' });
  });

  it('counts claim (even after dispute), acknowledge, and delegate as responded so responseOverdue never fires', () => {
    let state = openDefaultItem(0);

    for (const obId of ['obClaimResp', 'obAckResp', 'obDelResp'] as const) {
      state = applyCommand(state, {
        id: `c-${obId}`,
        type: 'obligation.create',
        actor: 'seatA',
        at: 0,
        payload: {
          obligationId: obId,
          itemId: 'item1',
          debtor: 'seatA',
          creditor: 'seatB',
          owes: 'result',
          responseBudgetMs: 200,
        },
      }).state;
    }

    // 1. claim at 50 -> dispute at 100 -> back to 'open' with respondedAt === 50
    state = applyCommand(state, {
      id: 'claim-resp',
      type: 'obligation.claim',
      actor: 'seatA',
      expectedRev: 1,
      at: 50,
      payload: { obligationId: 'obClaimResp', source: 'debtor' },
    }).state;
    expect(getObligation(state, 'obClaimResp')?.respondedAt).toBe(50);

    state = applyCommand(state, {
      id: 'dispute-resp',
      type: 'obligation.dispute',
      actor: 'seatB',
      expectedRev: 2,
      at: 100,
      payload: { obligationId: 'obClaimResp', reason: 'not finished yet' },
    }).state;
    expect(getObligation(state, 'obClaimResp')?.status).toBe('open');
    expect(getObligation(state, 'obClaimResp')?.respondedAt).toBe(50);

    // 2. acknowledge at 50
    state = applyCommand(state, {
      id: 'ack-resp',
      type: 'obligation.acknowledge',
      actor: 'seatA',
      expectedRev: 1,
      at: 50,
      payload: { obligationId: 'obAckResp' },
    }).state;
    expect(getObligation(state, 'obAckResp')?.respondedAt).toBe(50);

    // 3. delegate at 50, then settle handover_ack at 100 so obDelResp stopwatch runs past 200ms
    state = applyCommand(state, {
      id: 'del-resp',
      type: 'obligation.delegate',
      actor: 'seatA',
      expectedRev: 1,
      at: 50,
      payload: {
        obligationId: 'obDelResp',
        to: 'temp1',
        ackObligationId: 'ackDelResp',
      },
    }).state;
    expect(getObligation(state, 'obDelResp')?.respondedAt).toBe(50);
    state = applyCommand(state, {
      id: 'settle-ackDelResp',
      type: 'obligation.settle',
      actor: 'system',
      at: 100,
      payload: { obligationId: 'ackDelResp', evidence: { kind: 'click', ref: 'ack' } },
    }).state;

    // Tick at 500: all three open obligations have 450ms active elapsed (>= 200ms responseBudgetMs)
    const tick = applyCommand(state, {
      id: 'tick-500-responded',
      type: 'clock.tick',
      actor: 'system',
      at: 500,
      payload: {},
    });
    state = tick.state;
    expect(findEvents(tick.events, 'obligation.responseOverdue')).toEqual([]);
    for (const obId of ['obClaimResp', 'obAckResp', 'obDelResp'] as const) {
      expect(getObligation(state, obId)?.responseOverdue).toBe(false);
    }
  });
});
