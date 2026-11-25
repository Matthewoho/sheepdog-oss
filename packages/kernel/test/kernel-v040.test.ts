import { describe, expect, it } from 'vitest';
import {
  EMPTY_BODY_SHA256,
  KERNEL_VERSION,
  MAX_DELIVERY_PAYLOAD_BYTES,
  StateSchema,
  decide,
  evolve,
  getDelivery,
  getGrant,
  getItem,
  getObligation,
  initialState,
  listDeliveries,
  type Command,
  type Event,
  type State,
} from '../src/index.js';

const HASH_A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const HASH_B = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

function applyAll(start: State, cmds: readonly Command[]): { state: State; events: Event[] } {
  let state = start;
  const events: Event[] = [];
  for (const cmd of cmds) {
    const decision = decide(state, cmd);
    if (!decision.ok) {
      throw new Error(
        `Expected command '${cmd.id}' (${cmd.type}) to succeed, got ${decision.rejection.code}: ${decision.rejection.message}`,
      );
    }
    for (const ev of decision.events) {
      state = evolve(state, ev);
      events.push(ev);
    }
  }
  return { state, events };
}

function makeBaseState(): State {
  return applyAll(initialState(), [
    {
      id: 'c-pol',
      type: 'policy.apply',
      actor: 'system',
      at: 1000,
      payload: {
        version: 'v1',
        params: {
          archiveAfterMs: 86_400_000,
          reopenWindowMs: 86_400_000,
          defaultClaimWindowMs: 600_000,
        },
      },
    },
    {
      id: 'c-owner',
      type: 'party.register',
      actor: 'system',
      at: 1001,
      payload: { partyId: 'owner', kind: 'seat', roles: ['owner'] },
    },
    {
      id: 'c-triage',
      type: 'party.register',
      actor: 'system',
      at: 1002,
      payload: { partyId: 'triage', kind: 'seat', roles: ['triage'] },
    },
    {
      id: 'c-worker',
      type: 'party.register',
      actor: 'system',
      at: 1003,
      payload: { partyId: 'worker-a', kind: 'seat', roles: [] },
    },
    {
      id: 'c-worker-b',
      type: 'party.register',
      actor: 'system',
      at: 1004,
      payload: { partyId: 'worker-b', kind: 'seat', roles: [] },
    },
    {
      id: 'c-ext',
      type: 'party.register',
      actor: 'system',
      at: 1005,
      payload: { partyId: 'ext-user', kind: 'external', roles: [] },
    },
    {
      id: 'c-sig1',
      type: 'signal.record',
      actor: 'system',
      at: 1010,
      payload: {
        skeleton: {
          signalId: 'sig-1',
          source: 'demo',
          sourceId: 'm-1',
          channel: { id: 'ch-1', kind: 'dm' },
          sender: { ref: 'u-1', kind: 'human' },
          sentAt: 1009,
          refs: { mentions: [] },
          contentType: 'text',
          bodyHash: EMPTY_BODY_SHA256,
          bodyBytes: 0,
        },
      },
    },
    {
      id: 'c-item1',
      type: 'item.open',
      actor: 'system',
      at: 1020,
      payload: {
        itemId: 'item-1',
        title: 'Task One',
        responsible: 'worker-a',
        signals: ['sig-1'],
      },
    },
    {
      id: 'c-ob1',
      type: 'obligation.create',
      actor: 'system',
      at: 1030,
      payload: {
        obligationId: 'ob-1',
        itemId: 'item-1',
        debtor: 'worker-a',
        creditor: 'owner',
        owes: 'result',
      },
    },
  ]).state;
}

describe('Kernel 0.4.0 primitives (Item stop lock, Delivery lifecycle, Rules ack, Hard-deny, Intent attest)', () => {
  it('exports KERNEL_VERSION 0.4.0 and preserves strict JSON roundtrip equality', () => {
    expect(KERNEL_VERSION).toBe('0.4.0');
    const s = makeBaseState();
    const jsonRoundtrip = StateSchema.parse(JSON.parse(JSON.stringify(s)));
    expect(jsonRoundtrip).toStrictEqual(s);
    expect(listDeliveries(s)).toEqual([]);
  });

  it('enforces item.stop cascade-cancel, blocks intents WITHOUT consuming one_off grants, and item.resume deletes stop without resurrecting old deliveries', () => {
    const base = makeBaseState();
    const { state: s1 } = applyAll(base, [
      {
        id: 'c-grant-oneoff',
        type: 'grant.issue',
        actor: 'owner',
        at: 1040,
        payload: {
          grantId: 'g-oneoff',
          kind: 'one_off',
          effect: 'allow',
          scope: { tags: ['prod_write'], itemId: 'item-1', actor: ['worker-a'] },
          usesLeft: 1,
          grantedBy: 'owner',
          origin: 'click',
        },
      },
      {
        id: 'c-del-plan',
        type: 'delivery.plan',
        actor: 'system',
        at: 1050,
        payload: {
          deliveryId: 'del-1',
          targetParty: 'worker-a',
          itemId: 'item-1',
          obligationIds: ['ob-1'],
          signalIds: ['sig-1'],
          priority: 'normal',
          receiptRequired: true,
        },
      },
      {
        id: 'c-del-disp',
        type: 'delivery.dispatch',
        actor: 'system',
        at: 1060,
        payload: {
          deliveryId: 'del-1',
          attempt: 1,
          payloadHash: HASH_A,
          payloadBytes: 512,
          mode: 'turn',
          hostSessionRef: 'sess-1',
        },
      },
      {
        id: 'c-del-start',
        type: 'delivery.start',
        actor: 'system',
        at: 1070,
        payload: {
          deliveryId: 'del-1',
          hostSessionRef: 'sess-1',
          hostTurnRef: 'turn-1',
          evidenceKind: 'host_ack',
        },
      },
      {
        id: 'c-ack-rules',
        type: 'delivery.ackRules',
        actor: 'worker-a',
        at: 1075,
        expectedRev: 3,
        payload: { deliveryId: 'del-1', state: 'read' },
      },
    ]);

    // Non-owner cannot stop item
    const nonOwnerStop = decide(s1, {
      id: 'c-stop-bad',
      type: 'item.stop',
      actor: 'worker-a',
      at: 1080,
      expectedRev: 1,
      payload: { itemId: 'item-1', reasonCode: 'owner_stop' },
    });
    expect(nonOwnerStop.ok).toBe(false);

    // Owner stops item -> atomically cancels del-1
    const stopDec = decide(s1, {
      id: 'c-stop',
      type: 'item.stop',
      actor: 'owner',
      at: 1080,
      expectedRev: 1,
      payload: { itemId: 'item-1', reasonCode: 'owner_stop', causeSignalId: 'sig-1' },
    });
    expect(stopDec.ok).toBe(true);
    if (!stopDec.ok) throw new Error('unreachable');
    expect(stopDec.events.map((e) => e.type)).toEqual(['item.stopped', 'delivery.cancelled']);

    let sStopped = s1;
    for (const ev of stopDec.events) {
      sStopped = evolve(sStopped, ev);
    }
    expect(getItem(sStopped, 'item-1')?.stop).toEqual({
      at: 1080,
      by: 'owner',
      reasonCode: 'owner_stop',
      causeSignalId: 'sig-1',
    });
    expect(getDelivery(sStopped, 'del-1')?.status).toBe('cancelled');
    expect(getDelivery(sStopped, 'del-1')?.cancelReason).toBe('item_stopped');

    // Judging an intent on stopped item MUST deny AND MUST NOT consume one_off grant (M1 / M2)
    const judgeStopped = decide(sStopped, {
      id: 'c-judge-stopped',
      type: 'intent.judge',
      actor: 'system',
      at: 1090,
      payload: {
        intent: {
          intentId: 'int-1',
          actor: 'worker-a',
          itemId: 'item-1',
          itemIdProvenance: 'structural',
          deliveryId: 'del-1',
          kind: 'do',
          resolution: 'parsed',
          tags: [{ tag: 'prod_write', provenance: 'parsed' }],
          enforcement: 'pre_hook',
        },
      },
    });
    expect(judgeStopped.ok).toBe(true);
    if (!judgeStopped.ok) throw new Error('unreachable');
    expect(judgeStopped.events.length).toBe(1);
    const judgedEv = judgeStopped.events[0];
    expect(judgedEv?.type).toBe('intent.judged');
    if (judgedEv?.type === 'intent.judged') {
      expect(judgedEv.payload.decision).toBe('deny');
      expect(judgedEv.payload.denyReason).toBe('item_stopped');
      expect(judgedEv.payload.consumedGrants).toEqual([]);
    }
    expect(getGrant(sStopped, 'g-oneoff')?.usesLeft).toBe(1);

    // Planning a new delivery on stopped item is rejected
    const planStopped = decide(sStopped, {
      id: 'c-plan-stopped',
      type: 'delivery.plan',
      actor: 'system',
      at: 1095,
      payload: {
        deliveryId: 'del-blocked',
        targetParty: 'worker-a',
        itemId: 'item-1',
        priority: 'normal',
        receiptRequired: false,
      },
    });
    expect(planStopped.ok).toBe(false);

    // Owner resumes item -> stop key removed, old del-1 remains cancelled
    const { state: sResumed } = applyAll(sStopped, [
      {
        id: 'c-resume',
        type: 'item.resume',
        actor: 'owner',
        at: 1100,
        expectedRev: 2,
        payload: { itemId: 'item-1' },
      },
    ]);
    const resumedItem = getItem(sResumed, 'item-1');
    expect(resumedItem !== undefined && 'stop' in resumedItem).toBe(false);
    expect(getDelivery(sResumed, 'del-1')?.status).toBe('cancelled');
    expect(StateSchema.parse(JSON.parse(JSON.stringify(sResumed)))).toStrictEqual(sResumed);

    // Standalone cancelled delivery (without item) also denies without consuming grant
    const { state: sStandalone } = applyAll(sResumed, [
      {
        id: 'c-standalone-plan',
        type: 'delivery.plan',
        actor: 'system',
        at: 1110,
        payload: {
          deliveryId: 'del-standalone',
          targetParty: 'worker-a',
          priority: 'normal',
          receiptRequired: false,
        },
      },
      {
        id: 'c-standalone-cancel',
        type: 'delivery.cancel',
        actor: 'owner',
        at: 1115,
        expectedRev: 1,
        payload: { deliveryId: 'del-standalone', reasonCode: 'owner_cancel' },
      },
    ]);
    const judgeCancelled = decide(sStandalone, {
      id: 'c-judge-cancelled',
      type: 'intent.judge',
      actor: 'system',
      at: 1120,
      payload: {
        intent: {
          intentId: 'int-cancelled',
          actor: 'worker-a',
          deliveryId: 'del-standalone',
          kind: 'do',
          resolution: 'parsed',
          tags: [],
          enforcement: 'pre_hook',
        },
      },
    });
    expect(judgeCancelled.ok).toBe(true);
    if (judgeCancelled.ok && judgeCancelled.events[0]?.type === 'intent.judged') {
      expect(judgeCancelled.events[0].payload.decision).toBe('deny');
      expect(judgeCancelled.events[0].payload.denyReason).toBe('delivery_cancelled');
    }
  });

  it('enforces delivery state machine: payloadBytes <= 40000, verify(absent) is the sole dispatched->queued path, steer supersedes atomically, and report does not mutate obligation/item timestamps', () => {
    const base = makeBaseState();
    const { state: s1 } = applyAll(base, [
      {
        id: 'c-plan-1',
        type: 'delivery.plan',
        actor: 'system',
        at: 2000,
        payload: {
          deliveryId: 'd-1',
          targetParty: 'worker-a',
          itemId: 'item-1',
          obligationIds: ['ob-1'],
          signalIds: ['sig-1'],
          priority: 'normal',
          receiptRequired: true,
        },
      },
    ]);

    // Over 40,000 bytes rejected
    const overLimit = decide(s1, {
      id: 'c-disp-big',
      type: 'delivery.dispatch',
      actor: 'system',
      at: 2010,
      payload: {
        deliveryId: 'd-1',
        attempt: 1,
        payloadHash: HASH_A,
        payloadBytes: MAX_DELIVERY_PAYLOAD_BYTES + 1,
        mode: 'turn',
      },
    });
    expect(overLimit.ok).toBe(false);

    // Valid dispatch attempt 1 without hostSessionRef
    const { state: sDispatched } = applyAll(s1, [
      {
        id: 'c-disp-1',
        type: 'delivery.dispatch',
        actor: 'system',
        at: 2010,
        payload: {
          deliveryId: 'd-1',
          attempt: 1,
          payloadHash: HASH_A,
          payloadBytes: 40_000,
          mode: 'turn',
        },
      },
    ]);

    // Duplicate dispatch while dispatched MUST fail (M7)
    const dupDisp = decide(sDispatched, {
      id: 'c-disp-dup',
      type: 'delivery.dispatch',
      actor: 'system',
      at: 2020,
      payload: {
        deliveryId: 'd-1',
        attempt: 2,
        payloadHash: HASH_A,
        payloadBytes: 100,
        mode: 'turn',
      },
    });
    expect(dupDisp.ok).toBe(false);

    // verify(absent) transitions dispatched -> queued while keeping attempt = 1
    const { state: sRequeued } = applyAll(sDispatched, [
      {
        id: 'c-verify-absent',
        type: 'delivery.verify',
        actor: 'system',
        at: 2030,
        payload: { deliveryId: 'd-1', result: 'absent' },
      },
    ]);
    expect(getDelivery(sRequeued, 'd-1')?.status).toBe('queued');
    expect(getDelivery(sRequeued, 'd-1')?.attempt).toBe(1);

    // Re-dispatch with attempt=1 fails, attempt=2 succeeds
    expect(
      decide(sRequeued, {
        id: 'c-disp-wrong-att',
        type: 'delivery.dispatch',
        actor: 'system',
        at: 2040,
        payload: {
          deliveryId: 'd-1',
          attempt: 1,
          payloadHash: HASH_A,
          payloadBytes: 100,
          mode: 'turn',
        },
      }).ok,
    ).toBe(false);

    const { state: sStarted } = applyAll(sRequeued, [
      {
        id: 'c-disp-2',
        type: 'delivery.dispatch',
        actor: 'system',
        at: 2040,
        payload: {
          deliveryId: 'd-1',
          attempt: 2,
          payloadHash: HASH_A,
          payloadBytes: 256,
          mode: 'turn',
          hostSessionRef: 'sess-alpha',
        },
      },
      {
        id: 'c-verify-present',
        type: 'delivery.verify',
        actor: 'system',
        at: 2050,
        payload: {
          deliveryId: 'd-1',
          result: 'present',
          hostSessionRef: 'sess-alpha',
          hostTurnRef: 't-1',
        },
      },
    ]);
    expect(getDelivery(sStarted, 'd-1')?.status).toBe('started');
    expect(getDelivery(sStarted, 'd-1')?.hostSessionRef).toBe('sess-alpha');

    // Cannot finish completed without receipt when receiptRequired=true
    expect(
      decide(sStarted, {
        id: 'c-fin-no-rec',
        type: 'delivery.finish',
        actor: 'system',
        at: 2060,
        payload: { deliveryId: 'd-1', finishKind: 'completed' },
      }).ok,
    ).toBe(false);

    // Report receipt -> MUST NOT mutate obligation.respondedAt or item.lastActivityAt
    const itemLastBefore = getItem(sStarted, 'item-1')?.lastActivityAt;
    const obRespondedBefore = getObligation(sStarted, 'ob-1')?.respondedAt;
    const { state: sReported } = applyAll(sStarted, [
      {
        id: 'c-rep',
        type: 'delivery.report',
        actor: 'worker-a',
        at: 2070,
        expectedRev: getDelivery(sStarted, 'd-1')!.rev,
        payload: {
          deliveryId: 'd-1',
          outcome: 'done',
          obligationIds: ['ob-1'],
          signalIds: ['sig-1'],
          noteHash: HASH_B,
        },
      },
    ]);
    expect(getItem(sReported, 'item-1')?.lastActivityAt).toBe(itemLastBefore);
    expect(getObligation(sReported, 'ob-1')?.respondedAt).toBe(obRespondedBefore);
    expect(getDelivery(sReported, 'd-1')?.receipt?.outcome).toBe('done');

    // Steer with owner_urgent supersedes d-1 atomically
    const { state: sSteered } = applyAll(sReported, [
      {
        id: 'c-plan-urgent',
        type: 'delivery.plan',
        actor: 'system',
        at: 2080,
        payload: {
          deliveryId: 'd-urgent',
          targetParty: 'worker-a',
          itemId: 'item-1',
          priority: 'owner_urgent',
          receiptRequired: false,
        },
      },
      {
        id: 'c-disp-steer',
        type: 'delivery.dispatch',
        actor: 'system',
        at: 2085,
        payload: {
          deliveryId: 'd-urgent',
          attempt: 1,
          payloadHash: HASH_B,
          payloadBytes: 64,
          mode: 'steer',
          hostSessionRef: 'sess-alpha',
        },
      },
    ]);
    expect(getDelivery(sSteered, 'd-1')?.status).toBe('finished');
    expect(getDelivery(sSteered, 'd-1')?.finishKind).toBe('superseded');
    expect(getDelivery(sSteered, 'd-urgent')?.status).toBe('dispatched');
  });

  it('enforces rules_read inheritance, stale invalidation across session, lamb deny, self_protection hardDeny, and intent.attest without touching grants', () => {
    const base = makeBaseState();
    const { state: s1 } = applyAll(base, [
      {
        id: 'c-allow-all',
        type: 'grant.issue',
        actor: 'owner',
        at: 3000,
        payload: {
          grantId: 'g-allow-standing',
          kind: 'standing',
          effect: 'allow',
          scope: { tags: ['prod_write', 'info_leaves_org'], actor: ['worker-a'] },
          grantedBy: 'owner',
          origin: 'profile',
        },
      },
      {
        id: 'c-plan-d1',
        type: 'delivery.plan',
        actor: 'system',
        at: 3010,
        payload: {
          deliveryId: 'd-r1',
          targetParty: 'worker-a',
          itemId: 'item-1',
          priority: 'normal',
          receiptRequired: false,
        },
      },
      {
        id: 'c-disp-d1',
        type: 'delivery.dispatch',
        actor: 'system',
        at: 3015,
        payload: {
          deliveryId: 'd-r1',
          attempt: 1,
          payloadHash: HASH_A,
          payloadBytes: 64,
          mode: 'turn',
          hostSessionRef: 'sess-rules',
        },
      },
      {
        id: 'c-start-d1',
        type: 'delivery.start',
        actor: 'system',
        at: 3020,
        payload: {
          deliveryId: 'd-r1',
          hostSessionRef: 'sess-rules',
          evidenceKind: 'host_ack',
        },
      },
    ]);

    // Before rules_read -> tagged intent denied with rules_not_read
    const beforeRules = decide(s1, {
      id: 'c-j-before-rules',
      type: 'intent.judge',
      actor: 'system',
      at: 3025,
      payload: {
        intent: {
          intentId: 'i-before',
          actor: 'worker-a',
          deliveryId: 'd-r1',
          kind: 'do',
          resolution: 'parsed',
          tags: [{ tag: 'prod_write', provenance: 'parsed' }],
          enforcement: 'pre_hook',
        },
      },
    });
    expect(beforeRules.ok).toBe(true);
    if (beforeRules.ok && beforeRules.events[0]?.type === 'intent.judged') {
      expect(beforeRules.events[0].payload.decision).toBe('deny');
      expect(beforeRules.events[0].payload.denyReason).toBe('rules_not_read');
    }

    // Ack rules -> allowed; finish d-r1 -> start d-r2 inheriting rules ack
    const { state: s2 } = applyAll(s1, [
      {
        id: 'c-ack',
        type: 'delivery.ackRules',
        actor: 'worker-a',
        at: 3030,
        expectedRev: getDelivery(s1, 'd-r1')!.rev,
        payload: { deliveryId: 'd-r1', state: 'read' },
      },
      {
        id: 'c-fin-d1',
        type: 'delivery.finish',
        actor: 'system',
        at: 3035,
        payload: { deliveryId: 'd-r1', finishKind: 'completed' },
      },
      {
        id: 'c-plan-d2',
        type: 'delivery.plan',
        actor: 'system',
        at: 3040,
        payload: {
          deliveryId: 'd-r2',
          targetParty: 'worker-a',
          itemId: 'item-1',
          priority: 'normal',
          receiptRequired: false,
        },
      },
      {
        id: 'c-disp-d2',
        type: 'delivery.dispatch',
        actor: 'system',
        at: 3045,
        payload: {
          deliveryId: 'd-r2',
          attempt: 1,
          payloadHash: HASH_A,
          payloadBytes: 64,
          mode: 'turn',
          hostSessionRef: 'sess-rules',
        },
      },
      {
        id: 'c-start-d2',
        type: 'delivery.start',
        actor: 'system',
        at: 3050,
        payload: {
          deliveryId: 'd-r2',
          hostSessionRef: 'sess-rules',
          evidenceKind: 'host_ack',
          inheritRulesAckFrom: 'd-r1',
        },
      },
    ]);
    expect(getDelivery(s2, 'd-r2')?.rulesAckVersion).toBe('v1');

    // Now allowed for main session
    const afterRules = decide(s2, {
      id: 'c-j-after',
      type: 'intent.judge',
      actor: 'system',
      at: 3055,
      payload: {
        intent: {
          intentId: 'i-after',
          actor: 'worker-a',
          deliveryId: 'd-r2',
          sessionRole: 'main',
          kind: 'do',
          resolution: 'parsed',
          tags: [{ tag: 'prod_write', provenance: 'parsed' }],
          enforcement: 'pre_hook',
        },
      },
    });
    expect(afterRules.ok).toBe(true);
    if (afterRules.ok && afterRules.events[0]?.type === 'intent.judged') {
      expect(afterRules.events[0].payload.decision).toBe('allow');
      expect('denyReason' in afterRules.events[0].payload).toBe(false);
    }

    // Self-protection hardDeny beats even full allow standing grant (M12)
    const selfProt = decide(s2, {
      id: 'c-j-selfprot',
      type: 'intent.judge',
      actor: 'system',
      at: 3056,
      payload: {
        intent: {
          intentId: 'i-selfprot',
          actor: 'worker-a',
          deliveryId: 'd-r2',
          hardDeny: 'self_protection',
          kind: 'do',
          resolution: 'parsed',
          tags: [{ tag: 'prod_write', provenance: 'parsed' }],
          enforcement: 'pre_hook',
        },
      },
    });
    expect(selfProt.ok).toBe(true);
    if (selfProt.ok && selfProt.events[0]?.type === 'intent.judged') {
      expect(selfProt.events[0].payload.decision).toBe('deny');
      expect(selfProt.events[0].payload.denyReason).toBe('self_protection');
    }

    // Lamb session denied for say or tagged do
    const lambSay = decide(s2, {
      id: 'c-j-lamb',
      type: 'intent.judge',
      actor: 'system',
      at: 3057,
      payload: {
        intent: {
          intentId: 'i-lamb',
          actor: 'worker-a',
          deliveryId: 'd-r2',
          sessionRole: 'lamb',
          kind: 'say',
          resolution: 'parsed',
          tags: [],
          enforcement: 'pre_hook',
        },
      },
    });
    expect(lambSay.ok).toBe(true);
    if (lambSay.ok && lambSay.events[0]?.type === 'intent.judged') {
      expect(lambSay.events[0].payload.decision).toBe('deny');
      expect(lambSay.events[0].payload.denyReason).toBe('lamb_forbidden');
    }

    // System marks rules stale -> clears rulesAckVersion across ALL deliveries on sess-rules
    const { state: sStale } = applyAll(s2, [
      {
        id: 'c-stale',
        type: 'delivery.ackRules',
        actor: 'system',
        at: 3060,
        payload: { deliveryId: 'd-r2', state: 'stale' },
      },
    ]);
    expect(getDelivery(sStale, 'd-r1')?.rulesAckVersion).toBeUndefined();
    expect(getDelivery(sStale, 'd-r2')?.rulesAckVersion).toBeUndefined();

    // intent.attest submitted by party itself, never touches grants
    const attestDec = decide(sStale, {
      id: 'c-attest',
      type: 'intent.attest',
      actor: 'worker-a',
      at: 3070,
      payload: {
        intent: {
          intentId: 'i-off-1',
          actor: 'worker-a',
          kind: 'do',
          resolution: 'parsed',
          tags: [{ tag: 'prod_write', provenance: 'parsed' }],
          enforcement: 'pre_hook',
        },
        snapshotSeq: 10,
        decision: 'allow',
        offlineReason: 'snapshot_valid',
      },
    });
    expect(attestDec.ok).toBe(true);
    if (attestDec.ok) {
      expect(attestDec.events.map((e) => e.type)).toEqual(['intent.attested']);
    }

    // Cross-party attest rejected
    const badAttest = decide(sStale, {
      id: 'c-attest-bad',
      type: 'intent.attest',
      actor: 'worker-b',
      at: 3071,
      payload: {
        intent: {
          intentId: 'i-off-2',
          actor: 'worker-a',
          kind: 'do',
          resolution: 'parsed',
          tags: [],
          enforcement: 'pre_hook',
        },
        snapshotSeq: 10,
        decision: 'allow',
        offlineReason: 'snapshot_expired_untagged',
      },
    });
    expect(badAttest.ok).toBe(false);
  });
});
