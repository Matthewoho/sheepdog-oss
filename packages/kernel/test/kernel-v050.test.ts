import { describe, expect, it } from 'vitest';
import {
  CommandSchema,
  EMPTY_BODY_SHA256,
  KERNEL_VERSION,
  StateSchema,
  decide,
  evolve,
  getObligation,
  getSession,
  getSignal,
  initialState,
  listSessions,
  type Command,
  type State,
} from '../src/index.js';

const HASH_A = 'a'.repeat(64);

function applyAll(start: State, cmds: readonly Command[]): State {
  let state = start;
  for (const cmd of cmds) {
    const decision = decide(state, cmd);
    if (!decision.ok) {
      throw new Error(
        `Command '${cmd.id}' (${cmd.type}) rejected: ${decision.rejection.code}: ${decision.rejection.message}`,
      );
    }
    for (const ev of decision.events) {
      state = evolve(state, ev);
    }
  }
  return state;
}

function makeBaseState(): State {
  return applyAll(initialState(), [
    {
      id: 'pol-1',
      type: 'policy.apply',
      actor: 'system',
      at: 1000,
      payload: {
        version: 'v5',
        params: {
          archiveAfterMs: 86_400_000,
          reopenWindowMs: 86_400_000,
          defaultClaimWindowMs: 600_000,
        },
      },
    },
    {
      id: 'reg-owner',
      type: 'party.register',
      actor: 'system',
      at: 1001,
      payload: { partyId: 'owner', kind: 'seat', roles: ['owner'] },
    },
    {
      id: 'reg-worker',
      type: 'party.register',
      actor: 'system',
      at: 1002,
      payload: { partyId: 'worker-a', kind: 'seat', roles: [] },
    },
    {
      id: 'reg-worker-b',
      type: 'party.register',
      actor: 'system',
      at: 1003,
      payload: { partyId: 'worker-b', kind: 'seat', roles: [] },
    },
    {
      id: 'reg-ext',
      type: 'party.register',
      actor: 'system',
      at: 1004,
      payload: { partyId: 'ext-user', kind: 'external', roles: [] },
    },
  ]);
}

describe('Kernel 0.5.0 primitives (session.bind/close, inferred obligation.dispute, dmPeer & attachments)', () => {
  it('supports session.bind, session.close, session owner conflict checks, and JSON roundtrip', () => {
    expect(KERNEL_VERSION).toBe('0.5.0');
    const base = makeBaseState();

    // External party cannot bind a session
    const extBind = decide(base, {
      id: 'bind-ext',
      type: 'session.bind',
      actor: 'system',
      at: 2000,
      payload: {
        hostSessionRef: 'sess-ext',
        partyId: 'ext-user',
        hostKind: 'antigravity-desktop',
        lifecycle: 'standing',
      },
    });
    expect(extBind.ok).toBe(false);

    // Non-system actor cannot bind a session
    const actorBind = decide(base, {
      id: 'bind-actor',
      type: 'session.bind',
      actor: 'worker-a',
      at: 2000,
      payload: {
        hostSessionRef: 'sess-1',
        partyId: 'worker-a',
        hostKind: 'antigravity-desktop',
        lifecycle: 'standing',
      },
    });
    expect(actorBind.ok).toBe(false);

    const s1 = applyAll(base, [
      {
        id: 'bind-1',
        type: 'session.bind',
        actor: 'system',
        at: 2000,
        payload: {
          hostSessionRef: 'sess-1',
          partyId: 'worker-a',
          hostKind: 'antigravity-desktop',
          lifecycle: 'standing',
          model: 'claude-sonnet',
          reminder: 'Never deploy without owner confirmation.',
        },
      },
      {
        id: 'open-1',
        type: 'item.open',
        actor: 'system',
        at: 2005,
        payload: { itemId: 'item-1', title: 'Task', responsible: 'worker-b' },
      },
      {
        id: 'plan-b',
        type: 'delivery.plan',
        actor: 'system',
        at: 2010,
        payload: {
          deliveryId: 'del-b',
          targetParty: 'worker-b',
          itemId: 'item-1',
          priority: 'normal',
          receiptRequired: false,
        },
      },
    ]);

    expect(getSession(s1, 'sess-1')).toMatchObject({
      hostSessionRef: 'sess-1',
      partyId: 'worker-a',
      hostKind: 'antigravity-desktop',
      lifecycle: 'standing',
      status: 'open',
      model: 'claude-sonnet',
      reminder: 'Never deploy without owner confirmation.',
      rev: 1,
    });
    expect(listSessions(s1)).toHaveLength(1);
    expect(StateSchema.parse(JSON.parse(JSON.stringify(s1)))).toStrictEqual(s1);

    // Dispatching worker-b onto worker-a's bound open session MUST be rejected!
    const conflict = decide(s1, {
      id: 'disp-conflict',
      type: 'delivery.dispatch',
      actor: 'system',
      at: 2015,
      payload: {
        deliveryId: 'del-b',
        attempt: 1,
        payloadHash: HASH_A,
        payloadBytes: 12,
        mode: 'turn',
        hostSessionRef: 'sess-1',
      },
    });
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) {
      expect(conflict.rejection.code).toBe('forbidden');
    }

    // Close sess-1
    const sClosed = applyAll(s1, [
      {
        id: 'close-1',
        type: 'session.close',
        actor: 'system',
        at: 2020,
        payload: { hostSessionRef: 'sess-1', reason: 'retired' },
      },
    ]);
    expect(getSession(sClosed, 'sess-1')?.status).toBe('closed');
    expect(getSession(sClosed, 'sess-1')?.closeReason).toBe('retired');

    // Closing already-closed session is idempotent (0 events)
    const doubleClose = decide(sClosed, {
      id: 'close-2',
      type: 'session.close',
      actor: 'system',
      at: 2025,
      payload: { hostSessionRef: 'sess-1' },
    });
    expect(doubleClose.ok).toBe(true);
    if (doubleClose.ok) {
      expect(doubleClose.events).toEqual([]);
    }
  });

  it('allows system actor to dispute ONLY inferred claims with valid text evidenceSignalId', () => {
    const base = applyAll(makeBaseState(), [
      {
        id: 'sig-text',
        type: 'signal.record',
        actor: 'system',
        at: 2000,
        payload: {
          skeleton: {
            signalId: 'slack:ev-text',
            source: 'slack',
            sourceId: 'ev-text',
            channel: { id: 'slack:D01OWNER', kind: 'dm', dmPeer: 'self_bot' },
            sender: { ref: 'U_OWNER', kind: 'human' },
            sentAt: 2000,
            refs: { mentions: [] },
            contentType: 'text',
            bodyHash: HASH_A,
            bodyBytes: 20,
            attachments: [
              { id: 'F1', mimeType: 'image/png', bytes: 1024, name: 'shot.png', localPath: '/tmp/shot.png' },
            ],
          },
        },
      },
      {
        id: 'sig-click',
        type: 'signal.record',
        actor: 'system',
        at: 2001,
        payload: {
          skeleton: {
            signalId: 'slack:ev-click',
            source: 'slack',
            sourceId: 'ev-click',
            channel: { id: 'slack:D01OWNER', kind: 'dm', dmPeer: 'self_bot' },
            sender: { ref: 'U_OWNER', kind: 'human' },
            sentAt: 2001,
            refs: { mentions: [] },
            contentType: 'click',
            bodyHash: EMPTY_BODY_SHA256,
            bodyBytes: 0,
          },
        },
      },
      {
        id: 'item-1',
        type: 'item.open',
        actor: 'system',
        at: 2005,
        payload: { itemId: 'item-1', title: 'Ask', responsible: 'worker-a' },
      },
      {
        id: 'ob-inferred',
        type: 'obligation.create',
        actor: 'system',
        at: 2010,
        payload: {
          obligationId: 'ob-inf',
          itemId: 'item-1',
          debtor: 'owner',
          creditor: 'worker-a',
          owes: 'decision',
        },
      },
      {
        id: 'ob-explicit',
        type: 'obligation.create',
        actor: 'system',
        at: 2011,
        payload: {
          obligationId: 'ob-exp',
          itemId: 'item-1',
          debtor: 'owner',
          creditor: 'worker-a',
          owes: 'decision',
        },
      },
      {
        id: 'claim-inf',
        type: 'obligation.claim',
        actor: 'system',
        at: 2020,
        payload: {
          obligationId: 'ob-inf',
          source: 'inferred',
        },
      },
      {
        id: 'claim-exp',
        type: 'obligation.claim',
        actor: 'owner',
        at: 2021,
        expectedRev: 1,
        payload: {
          obligationId: 'ob-exp',
          source: 'debtor',
        },
      },
    ]);

    expect(getSignal(base, 'slack:ev-text')?.channel?.dmPeer).toBe('self_bot');
    expect(getSignal(base, 'slack:ev-text')?.attachments).toHaveLength(1);
    expect(getObligation(base, 'ob-inf')?.claimSource).toBe('inferred');
    expect(getObligation(base, 'ob-exp')?.claimSource).toBe('debtor');

    // System dispute on debtor claim MUST be rejected
    const expDispute = decide(base, {
      id: 'disp-exp',
      type: 'obligation.dispute',
      actor: 'system',
      at: 2030,
      payload: {
        obligationId: 'ob-exp',
        reason: 'should fail',
        evidenceSignalId: 'slack:ev-text',
      },
    });
    expect(expDispute.ok).toBe(false);

    // System dispute without evidenceSignalId MUST be rejected
    const noEvDispute = decide(base, {
      id: 'disp-no-ev',
      type: 'obligation.dispute',
      actor: 'system',
      at: 2030,
      payload: { obligationId: 'ob-inf', reason: 'missing evidence' },
    });
    expect(noEvDispute.ok).toBe(false);

    // System dispute with non-text (click) evidenceSignalId MUST be rejected
    const clickEvDispute = decide(base, {
      id: 'disp-click-ev',
      type: 'obligation.dispute',
      actor: 'system',
      at: 2030,
      payload: {
        obligationId: 'ob-inf',
        reason: 'click is not text',
        evidenceSignalId: 'slack:ev-click',
      },
    });
    expect(clickEvDispute.ok).toBe(false);

    // System dispute on inferred claim with valid text signal SUCCEEDS
    const afterDispute = applyAll(base, [
      {
        id: 'disp-ok',
        type: 'obligation.dispute',
        actor: 'system',
        at: 2035,
        payload: {
          obligationId: 'ob-inf',
          reason: 'owner typed correction within 10m',
          evidenceSignalId: 'slack:ev-text',
        },
      },
    ]);
    expect(getObligation(afterDispute, 'ob-inf')?.status).toBe('open');
    expect(getObligation(afterDispute, 'ob-inf')?.claimSource).toBeUndefined();
  });

  it('rejects >16 attachments in SignalSkeleton via CommandSchema', () => {
    const tooMany = Array.from({ length: 17 }, (_, i) => ({
      id: `F${String(i)}`,
      mimeType: 'image/png',
      bytes: 100,
    }));
    const parsed = CommandSchema.safeParse({
      id: 'sig-too-many',
      type: 'signal.record',
      actor: 'system',
      at: 2000,
      payload: {
        skeleton: {
          signalId: 'slack:att-overflow',
          source: 'slack',
          sourceId: 'att-overflow',
          channel: { id: 'slack:C123456', kind: 'group' },
          sender: { ref: 'U1', kind: 'human' },
          sentAt: 2000,
          refs: { mentions: [] },
          contentType: 'text',
          bodyHash: HASH_A,
          bodyBytes: 10,
          attachments: tooMany,
        },
      },
    });
    expect(parsed.success).toBe(false);
  });
});
