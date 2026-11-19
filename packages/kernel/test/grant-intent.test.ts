import { describe, expect, it } from 'vitest';
import { getGrant, GrantScopeSchema, type Command, type Grant } from '../src/index.js';
import {
  applyCommand,
  findEvents,
  rejectCommand,
  setupBaseState,
} from './helpers.js';

describe('Grants and intent.judge', () => {
  it('covers grant.issue and grant.revoke positive and negative rules including F14 and F18', () => {
    let state = setupBaseState();
    state = applyCommand(state, {
      id: 'o1',
      type: 'item.open',
      actor: 'seatA',
      at: 10,
      payload: { itemId: 'item1', title: 'Item 1', responsible: 'seatA' },
    }).state;

    expect(
      rejectCommand(state, {
        id: 'g-not-owner',
        type: 'grant.issue',
        actor: 'system',
        at: 20,
        payload: {
          grantId: 'g1',
          kind: 'standing',
          effect: 'allow',
          scope: { tags: ['prod_write'] },
          grantedBy: 'seatA',
          origin: 'profile',
        },
      }).code,
    ).toBe('forbidden');

    expect(
      rejectCommand(state, {
        id: 'g-proxy-forbid',
        type: 'grant.issue',
        actor: 'seatA',
        at: 20,
        payload: {
          grantId: 'g1',
          kind: 'standing',
          effect: 'allow',
          scope: { tags: ['prod_write'] },
          grantedBy: 'owner1',
          origin: 'profile',
        },
      }).code,
    ).toBe('forbidden');

    // F14: one_off requires effect allow/allow_report, scope.itemId, and usesLeft >= 1; standing forbids usesLeft
    expect(
      rejectCommand(state, {
        id: 'g-oneoff-bad-effect',
        type: 'grant.issue',
        actor: 'owner1',
        at: 20,
        payload: {
          grantId: 'g-bad',
          kind: 'one_off',
          effect: 'deny',
          scope: { tags: ['prod_write'], itemId: 'item1' },
          usesLeft: 1,
          grantedBy: 'owner1',
          origin: 'click',
        },
      }).code,
    ).toBe('invalid_payload');

    expect(
      rejectCommand(state, {
        id: 'g-oneoff-no-item',
        type: 'grant.issue',
        actor: 'owner1',
        at: 20,
        payload: {
          grantId: 'g-bad-2',
          kind: 'one_off',
          effect: 'allow',
          scope: { tags: ['prod_write'] },
          usesLeft: 1,
          grantedBy: 'owner1',
          origin: 'click',
        },
      }).code,
    ).toBe('invalid_payload');

    expect(
      rejectCommand(state, {
        id: 'g-oneoff-no-uses',
        type: 'grant.issue',
        actor: 'owner1',
        at: 20,
        payload: {
          grantId: 'g-bad-3',
          kind: 'one_off',
          effect: 'allow',
          scope: { tags: ['prod_write'], itemId: 'item1' },
          grantedBy: 'owner1',
          origin: 'click',
        },
      }).code,
    ).toBe('invalid_payload');

    expect(
      rejectCommand(state, {
        id: 'g-standing-with-uses',
        type: 'grant.issue',
        actor: 'owner1',
        at: 20,
        payload: {
          grantId: 'g-bad-4',
          kind: 'standing',
          effect: 'allow',
          scope: { tags: ['prod_write'] },
          usesLeft: 2,
          grantedBy: 'owner1',
          origin: 'profile',
        },
      }).code,
    ).toBe('invalid_payload');

    // Positive: owner issues standing grant directly
    state = applyCommand(state, {
      id: 'g-ok',
      type: 'grant.issue',
      actor: 'owner1',
      at: 25,
      payload: {
        grantId: 'g1',
        kind: 'standing',
        effect: 'allow',
        scope: { tags: ['prod_write'] },
        grantedBy: 'owner1',
        origin: 'profile',
      },
    }).state;
    expect(getGrant(state, 'g1')?.rev).toBe(1);

    // F18: grant applies before revoke -> allow, and ceases to apply after revoke -> ask
    const beforeRevoke = applyCommand(state, {
      id: 'j-before-revoke',
      type: 'intent.judge',
      actor: 'system',
      at: 26,
      payload: {
        intent: {
          intentId: 'int-before-rev',
          actor: 'seatA',
          kind: 'do',
          resolution: 'parsed',
          tags: [{ tag: 'prod_write', provenance: 'parsed' }],
          enforcement: 'pre_hook',
        },
      },
    });
    expect(findEvents(beforeRevoke.events, 'intent.judged')[0]?.payload.decision).toBe('allow');

    expect(
      rejectCommand(state, {
        id: 'g-dup',
        type: 'grant.issue',
        actor: 'system',
        at: 26,
        payload: {
          grantId: 'g1',
          kind: 'standing',
          effect: 'ask',
          scope: { tags: ['prod_write'] },
          grantedBy: 'owner1',
          origin: 'profile',
        },
      }).code,
    ).toBe('already_exists');

    expect(
      rejectCommand(state, {
        id: 'rev-forbid',
        type: 'grant.revoke',
        actor: 'seatA',
        expectedRev: 1,
        at: 30,
        payload: { grantId: 'g1' },
      }).code,
    ).toBe('forbidden');

    state = applyCommand(state, {
      id: 'rev-ok',
      type: 'grant.revoke',
      actor: 'owner1',
      expectedRev: 1,
      at: 31,
      payload: { grantId: 'g1' },
    }).state;
    expect(getGrant(state, 'g1')?.revoked).toBe(true);

    const afterRevoke = applyCommand(state, {
      id: 'j-after-revoke',
      type: 'intent.judge',
      actor: 'system',
      at: 32,
      payload: {
        intent: {
          intentId: 'int-after-rev',
          actor: 'seatA',
          kind: 'do',
          resolution: 'parsed',
          tags: [{ tag: 'prod_write', provenance: 'parsed' }],
          enforcement: 'pre_hook',
        },
      },
    });
    expect(findEvents(afterRevoke.events, 'intent.judged')[0]?.payload.decision).toBe('ask');

    expect(
      rejectCommand(state, {
        id: 'rev-twice',
        type: 'grant.revoke',
        actor: 'owner1',
        expectedRev: 2,
        at: 33,
        payload: { grantId: 'g1' },
      }).code,
    ).toBe('invalid_state');
  });

  it('implements all 8 steps of Section 5.4 judgment algorithm including E31, F15, F16, and F17', () => {
    let state = setupBaseState();
    state = applyCommand(state, {
      id: 'o1',
      type: 'item.open',
      actor: 'seatA',
      at: 0,
      payload: { itemId: 'item1', title: 'Deploy', responsible: 'seatA' },
    }).state;
    state = applyCommand(state, {
      id: 'o2',
      type: 'item.open',
      actor: 'seatA',
      at: 0,
      payload: { itemId: 'item2', title: 'Other item', responsible: 'seatA' },
    }).state;

    const nonSysJudge: Command = {
      id: 'j-forbid',
      type: 'intent.judge',
      actor: 'owner1',
      at: 10,
      payload: {
        intent: {
          intentId: 'int0',
          actor: 'seatA',
          kind: 'say',
          resolution: 'parsed',
          tags: [],
          enforcement: 'none',
        },
      },
    };
    expect(rejectCommand(state, nonSysJudge).code).toBe('forbidden');

    const emptyJudge = applyCommand(state, {
      id: 'j-empty',
      type: 'intent.judge',
      actor: 'system',
      at: 10,
      payload: {
        intent: {
          intentId: 'int-empty',
          actor: 'seatA',
          kind: 'say',
          resolution: 'unparsed',
          tags: [],
          enforcement: 'none',
        },
      },
    });
    expect(emptyJudge.events).toHaveLength(1);
    expect(findEvents(emptyJudge.events, 'intent.judged')[0]?.payload).toMatchObject({
      intentId: 'int-empty',
      decision: 'allow',
      perTag: {},
      appliedGrants: [],
      policyVersion: 'v1',
    });

    const unparsedDo = applyCommand(state, {
      id: 'j-unparsed-do',
      type: 'intent.judge',
      actor: 'system',
      at: 15,
      payload: {
        intent: {
          intentId: 'int-unparsed',
          actor: 'seatA',
          kind: 'do',
          resolution: 'unparsed',
          tags: [],
          enforcement: 'pre_hook',
        },
      },
    });
    expect(findEvents(unparsedDo.events, 'intent.judged')[0]?.payload).toMatchObject({
      decision: 'ask',
      perTag: { prod_write: { decision: 'ask', grants: [] } },
    });

    state = applyCommand(state, {
      id: 'g-allow-res',
      type: 'grant.issue',
      actor: 'system',
      at: 20,
      payload: {
        grantId: 'g-allow-res',
        kind: 'standing',
        effect: 'allow',
        scope: { tags: ['prod_write'], resource: 'svc-a', actor: ['seatA'] },
        validFrom: 20,
        validUntil: 100,
        grantedBy: 'owner1',
        origin: 'profile',
      },
    }).state;

    state = applyCommand(state, {
      id: 'g-deny-destr',
      type: 'grant.issue',
      actor: 'system',
      at: 20,
      payload: {
        grantId: 'g-deny-destr',
        kind: 'standing',
        effect: 'deny',
        scope: { tags: ['destructive'], resource: 'svc-a' },
        grantedBy: 'owner1',
        origin: 'profile',
      },
    }).state;

    // E31: validFrom/validUntil inclusive endpoints (20 and 100 allow; 19 and 101 ask)
    for (const [at, expected] of [
      [19, 'ask'],
      [20, 'allow'],
      [100, 'allow'],
      [101, 'ask'],
    ] as const) {
      const res = applyCommand(state, {
        id: `j-window-${String(at)}`,
        type: 'intent.judge',
        actor: 'system',
        at,
        payload: {
          intent: {
            intentId: `int-window-${String(at)}`,
            actor: 'seatA',
            kind: 'do',
            resolution: 'parsed',
            tags: [{ tag: 'prod_write', provenance: 'parsed' }],
            resource: { ref: 'svc-a', provenance: 'parsed' },
            enforcement: 'pre_hook',
          },
        },
      });
      expect(findEvents(res.events, 'intent.judged')[0]?.payload.decision).toBe(expected);
    }

    // F16: resource scope mismatch or omitted resource -> does not match g-allow-res -> ask
    for (const resource of [undefined, { ref: 'svc-b', provenance: 'parsed' as const }]) {
      const res = applyCommand(state, {
        id: `j-res-${resource?.ref ?? 'none'}`,
        type: 'intent.judge',
        actor: 'system',
        at: 50,
        payload: {
          intent: {
            intentId: `int-res-${resource?.ref ?? 'none'}`,
            actor: 'seatA',
            kind: 'do',
            resolution: 'parsed',
            tags: [{ tag: 'prod_write', provenance: 'parsed' }],
            ...(resource !== undefined ? { resource } : {}),
            enforcement: 'pre_hook',
          },
        },
      });
      expect(findEvents(res.events, 'intent.judged')[0]?.payload.decision).toBe('ask');
    }

    // F17: actor scope mismatch ('seatB' != ['seatA']) -> ask
    const wrongActorRes = applyCommand(state, {
      id: 'j-wrong-actor',
      type: 'intent.judge',
      actor: 'system',
      at: 50,
      payload: {
        intent: {
          intentId: 'int-wrong-actor',
          actor: 'seatB',
          kind: 'do',
          resolution: 'parsed',
          tags: [{ tag: 'prod_write', provenance: 'parsed' }],
          resource: { ref: 'svc-a', provenance: 'parsed' },
          enforcement: 'pre_hook',
        },
      },
    });
    expect(findEvents(wrongActorRes.events, 'intent.judged')[0]?.payload.decision).toBe('ask');

    // Claimed provenance blocked for relaxing grant, allowed for tightening deny
    const claimedAsk = applyCommand(state, {
      id: 'j-claimed-relax',
      type: 'intent.judge',
      actor: 'system',
      at: 51,
      payload: {
        intent: {
          intentId: 'int-claimed-relax',
          actor: 'seatA',
          kind: 'do',
          resolution: 'parsed',
          tags: [{ tag: 'prod_write', provenance: 'parsed' }],
          resource: { ref: 'svc-a', provenance: 'claimed' },
          enforcement: 'pre_hook',
        },
      },
    });
    expect(findEvents(claimedAsk.events, 'intent.judged')[0]?.payload.decision).toBe('ask');

    const claimedDeny = applyCommand(state, {
      id: 'j-claimed-deny',
      type: 'intent.judge',
      actor: 'system',
      at: 52,
      payload: {
        intent: {
          intentId: 'int-claimed-deny',
          actor: 'seatA',
          kind: 'do',
          resolution: 'parsed',
          tags: [{ tag: 'destructive', provenance: 'claimed' }],
          resource: { ref: 'svc-a', provenance: 'claimed' },
          enforcement: 'pre_hook',
        },
      },
    });
    expect(findEvents(claimedDeny.events, 'intent.judged')[0]?.payload.decision).toBe('deny');

    // Step 5: enforcement === 'none' downgrades allow -> allow_report
    const noHookDowngrade = applyCommand(state, {
      id: 'j-no-hook',
      type: 'intent.judge',
      actor: 'system',
      at: 53,
      payload: {
        intent: {
          intentId: 'int-no-hook',
          actor: 'seatA',
          kind: 'do',
          resolution: 'parsed',
          tags: [{ tag: 'prod_write', provenance: 'parsed' }],
          resource: { ref: 'svc-a', provenance: 'parsed' },
          enforcement: 'none',
        },
      },
    });
    expect(findEvents(noHookDowngrade.events, 'intent.judged')[0]?.payload.decision).toBe(
      'allow_report',
    );

    // One-off grant scoped to item1
    state = applyCommand(state, {
      id: 'g-oneoff',
      type: 'grant.issue',
      actor: 'owner1',
      at: 60,
      payload: {
        grantId: 'g-oneoff',
        kind: 'one_off',
        effect: 'allow',
        scope: { tags: ['destructive', 'spend'], itemId: 'item1' },
        usesLeft: 1,
        grantedBy: 'owner1',
        origin: 'click',
      },
    }).state;

    // F15: one-off scoped to item1 MUST NOT match item2 or omitted itemId
    for (const wrongItem of ['item2', undefined] as const) {
      const res = applyCommand(state, {
        id: `j-wrong-item-${wrongItem ?? 'none'}`,
        type: 'intent.judge',
        actor: 'system',
        at: 60,
        payload: {
          intent: {
            intentId: `int-wrong-item-${wrongItem ?? 'none'}`,
            actor: 'seatA',
            ...(wrongItem !== undefined
              ? { itemId: wrongItem, itemIdProvenance: 'parsed' as const }
              : {}),
            kind: 'do',
            resolution: 'parsed',
            tags: [{ tag: 'spend', provenance: 'parsed' }],
            enforcement: 'pre_hook',
          },
        },
      });
      expect(findEvents(res.events, 'intent.judged')[0]?.payload.decision).toBe('ask');
      expect(getGrant(state, 'g-oneoff')?.usesLeft).toBe(1);
    }

    // Overall decision 'ask' MUST NOT consume one-off grant
    const notConsumed = applyCommand(state, {
      id: 'j-ask-noconsume',
      type: 'intent.judge',
      actor: 'system',
      at: 61,
      payload: {
        intent: {
          intentId: 'int-ask',
          actor: 'seatA',
          itemId: 'item1',
          itemIdProvenance: 'parsed',
          kind: 'do',
          resolution: 'parsed',
          tags: [
            { tag: 'destructive', provenance: 'parsed' },
            { tag: 'info_leaves_org', provenance: 'parsed' },
          ],
          resource: { ref: 'svc-a', provenance: 'parsed' },
          enforcement: 'pre_hook',
        },
      },
    });
    state = notConsumed.state;
    expect(notConsumed.events).toHaveLength(1);
    expect(findEvents(notConsumed.events, 'intent.judged')[0]?.payload.decision).toBe('ask');
    expect(findEvents(notConsumed.events, 'intent.judged')[0]?.payload.consumedGrants).toEqual([]);
    expect(getGrant(state, 'g-oneoff')?.usesLeft).toBe(1);

    // Overall decision 'allow' consumes one-off once across two tags
    const consumed = applyCommand(state, {
      id: 'j-allow-consume',
      type: 'intent.judge',
      actor: 'system',
      at: 62,
      payload: {
        intent: {
          intentId: 'int-allow',
          actor: 'seatA',
          itemId: 'item1',
          itemIdProvenance: 'parsed',
          kind: 'do',
          resolution: 'parsed',
          tags: [
            { tag: 'destructive', provenance: 'parsed' },
            { tag: 'spend', provenance: 'parsed' },
          ],
          resource: { ref: 'svc-a', provenance: 'parsed' },
          enforcement: 'pre_hook',
        },
      },
    });
    state = consumed.state;
    expect(consumed.events.map((e) => e.type)).toEqual(['intent.judged', 'grant.used']);
    expect(getGrant(state, 'g-oneoff')?.usesLeft).toBe(0);

    // Exhausted one-off no longer applies -> standing deny applies
    const exhausted = applyCommand(state, {
      id: 'j-exhausted',
      type: 'intent.judge',
      actor: 'system',
      at: 63,
      payload: {
        intent: {
          intentId: 'int-exhausted',
          actor: 'seatA',
          itemId: 'item1',
          itemIdProvenance: 'parsed',
          kind: 'do',
          resolution: 'parsed',
          tags: [{ tag: 'destructive', provenance: 'parsed' }],
          resource: { ref: 'svc-a', provenance: 'parsed' },
          enforcement: 'pre_hook',
        },
      },
    });
    expect(findEvents(exhausted.events, 'intent.judged')[0]?.payload.decision).toBe('deny');
  });

  it('rejects intent.judge when intent references unregistered actor/requester or unknown itemId, and checks requester provenance', () => {
    let state = setupBaseState();
    state = applyCommand(state, {
      id: 'o1',
      type: 'item.open',
      actor: 'seatA',
      at: 0,
      payload: { itemId: 'item1', title: 'Req test', responsible: 'seatA' },
    }).state;
    state = applyCommand(state, {
      id: 'g-req',
      type: 'grant.issue',
      actor: 'owner1',
      at: 5,
      payload: {
        grantId: 'g-req',
        kind: 'standing',
        effect: 'allow_report',
        scope: { tags: ['prod_write'], requester: ['owner1'] },
        grantedBy: 'owner1',
        origin: 'profile',
      },
    }).state;

    expect(
      rejectCommand(state, {
        id: 'j-no-actor',
        type: 'intent.judge',
        actor: 'system',
        at: 10,
        payload: {
          intent: {
            intentId: 'int1',
            actor: 'ghost',
            kind: 'do',
            resolution: 'parsed',
            tags: [],
            enforcement: 'pre_hook',
          },
        },
      }).code,
    ).toBe('not_found');

    expect(
      rejectCommand(state, {
        id: 'j-no-item',
        type: 'intent.judge',
        actor: 'system',
        at: 10,
        payload: {
          intent: {
            intentId: 'int1',
            actor: 'seatA',
            itemId: 'missing-item',
            itemIdProvenance: 'parsed',
            kind: 'do',
            resolution: 'parsed',
            tags: [],
            enforcement: 'pre_hook',
          },
        },
      }).code,
    ).toBe('not_found');

    const structuralRes = applyCommand(state, {
      id: 'j-req-struct',
      type: 'intent.judge',
      actor: 'system',
      at: 11,
      payload: {
        intent: {
          intentId: 'int-struct',
          actor: 'seatA',
          kind: 'do',
          resolution: 'parsed',
          tags: [{ tag: 'prod_write', provenance: 'parsed' }],
          requester: { party: 'owner1', provenance: 'structural' },
          enforcement: 'pre_hook',
        },
      },
    });
    expect(findEvents(structuralRes.events, 'intent.judged')[0]?.payload.decision).toBe(
      'allow_report',
    );

    const claimedRes = applyCommand(state, {
      id: 'j-req-claimed',
      type: 'intent.judge',
      actor: 'system',
      at: 12,
      payload: {
        intent: {
          intentId: 'int-claimed',
          actor: 'seatA',
          kind: 'do',
          resolution: 'parsed',
          tags: [{ tag: 'prod_write', provenance: 'parsed' }],
          requester: { party: 'owner1', provenance: 'claimed' },
          enforcement: 'pre_hook',
        },
      },
    });
    expect(findEvents(claimedRes.events, 'intent.judged')[0]?.payload.decision).toBe('ask');
  });

  it('enforces Spec v5 worst-case uncertain evaluation, tie-breaking, and regressions', () => {
    let state = setupBaseState();
    state = applyCommand(state, {
      id: 'o1',
      type: 'item.open',
      actor: 'seatA',
      at: 0,
      payload: { itemId: 'item1', title: 'Spec v5 regression item', responsible: 'seatA' },
    }).state;

    // 1. Unrestricted standing allow + requester-scoped standing deny; omitted requester -> deny
    let denyReqState = applyCommand(state, {
      id: 'g1-allow',
      type: 'grant.issue',
      actor: 'owner1',
      at: 1,
      payload: {
        grantId: 'g1-allow',
        kind: 'standing',
        effect: 'allow',
        scope: { tags: ['prod_write'] },
        grantedBy: 'owner1',
        origin: 'profile',
      },
    }).state;
    denyReqState = applyCommand(denyReqState, {
      id: 'g1-deny-req',
      type: 'grant.issue',
      actor: 'owner1',
      at: 2,
      payload: {
        grantId: 'g1-deny-req',
        kind: 'standing',
        effect: 'deny',
        scope: { tags: ['prod_write'], requester: ['seatB'] },
        grantedBy: 'owner1',
        origin: 'profile',
      },
    }).state;

    const omittedReqRes = applyCommand(denyReqState, {
      id: 'j-v5-omitted-req',
      type: 'intent.judge',
      actor: 'system',
      at: 10,
      payload: {
        intent: {
          intentId: 'int-v5-omitted-req',
          actor: 'seatA',
          itemId: 'item1',
          itemIdProvenance: 'parsed',
          kind: 'do',
          resolution: 'parsed',
          tags: [{ tag: 'prod_write', provenance: 'parsed' }],
          resource: { ref: 'svc-a', provenance: 'parsed' },
          enforcement: 'pre_hook',
        },
      },
    });
    expect(findEvents(omittedReqRes.events, 'intent.judged')[0]?.payload).toMatchObject({
      decision: 'deny',
      uncertain: ['requester'],
      assumed: { requester: 'seatB' },
      appliedGrants: ['g1-deny-req'],
      consumedGrants: [],
    });

    // 2. Unrestricted standing allow + resource:'X'-scoped standing deny; claimed resource:'Y' -> deny
    let denyResState = applyCommand(state, {
      id: 'g2-allow',
      type: 'grant.issue',
      actor: 'owner1',
      at: 1,
      payload: {
        grantId: 'g2-allow',
        kind: 'standing',
        effect: 'allow',
        scope: { tags: ['prod_write'] },
        grantedBy: 'owner1',
        origin: 'profile',
      },
    }).state;
    denyResState = applyCommand(denyResState, {
      id: 'g2-deny-x',
      type: 'grant.issue',
      actor: 'owner1',
      at: 2,
      payload: {
        grantId: 'g2-deny-x',
        kind: 'standing',
        effect: 'deny',
        scope: { tags: ['prod_write'], resource: 'X' },
        grantedBy: 'owner1',
        origin: 'profile',
      },
    }).state;

    const claimedFakeRes = applyCommand(denyResState, {
      id: 'j-v5-claimed-fake-res',
      type: 'intent.judge',
      actor: 'system',
      at: 10,
      payload: {
        intent: {
          intentId: 'int-v5-claimed-fake-res',
          actor: 'seatA',
          itemId: 'item1',
          itemIdProvenance: 'parsed',
          kind: 'do',
          resolution: 'parsed',
          tags: [{ tag: 'prod_write', provenance: 'parsed' }],
          resource: { ref: 'Y', provenance: 'claimed' },
          requester: { party: 'owner1', provenance: 'structural' },
          enforcement: 'pre_hook',
        },
      },
    });
    expect(findEvents(claimedFakeRes.events, 'intent.judged')[0]?.payload).toMatchObject({
      decision: 'deny',
      uncertain: ['resource'],
      assumed: { resource: 'X' },
      appliedGrants: ['g2-deny-x'],
      consumedGrants: [],
    });

    // 3. Unrestricted standing allow + resource-scoped standing allow; claimed resource -> allow (not extra ask)
    let redundantAllowState = applyCommand(state, {
      id: 'g3-allow',
      type: 'grant.issue',
      actor: 'owner1',
      at: 1,
      payload: {
        grantId: 'g3-allow',
        kind: 'standing',
        effect: 'allow',
        scope: { tags: ['prod_write'] },
        grantedBy: 'owner1',
        origin: 'profile',
      },
    }).state;
    redundantAllowState = applyCommand(redundantAllowState, {
      id: 'g3-allow-res',
      type: 'grant.issue',
      actor: 'owner1',
      at: 2,
      payload: {
        grantId: 'g3-allow-res',
        kind: 'standing',
        effect: 'allow',
        scope: { tags: ['prod_write'], resource: 'svc-x' },
        grantedBy: 'owner1',
        origin: 'profile',
      },
    }).state;

    const redundantRes = applyCommand(redundantAllowState, {
      id: 'j-v5-redundant-allow',
      type: 'intent.judge',
      actor: 'system',
      at: 10,
      payload: {
        intent: {
          intentId: 'int-v5-redundant-allow',
          actor: 'seatA',
          kind: 'do',
          resolution: 'parsed',
          tags: [{ tag: 'prod_write', provenance: 'parsed' }],
          resource: { ref: 'svc-y', provenance: 'claimed' },
          enforcement: 'pre_hook',
        },
      },
    });
    expect(findEvents(redundantRes.events, 'intent.judged')[0]?.payload).toMatchObject({
      decision: 'allow',
      uncertain: ['resource', 'requester', 'itemId'],
      assumed: { resource: null, requester: null, itemId: null },
      appliedGrants: ['g3-allow'],
      consumedGrants: [],
    });

    // 4. Unrestricted standing allow + requester-scoped standing allow_report; parsed -> claimed stays allow_report (seed 2595193863 shape)
    let allowReportState = applyCommand(state, {
      id: 'g4-allow',
      type: 'grant.issue',
      actor: 'owner1',
      at: 1,
      payload: {
        grantId: 'g4-allow',
        kind: 'standing',
        effect: 'allow',
        scope: { tags: ['prod_write'] },
        grantedBy: 'owner1',
        origin: 'profile',
      },
    }).state;
    allowReportState = applyCommand(allowReportState, {
      id: 'g4-req-report',
      type: 'grant.issue',
      actor: 'owner1',
      at: 2,
      payload: {
        grantId: 'g4-req-report',
        kind: 'standing',
        effect: 'allow_report',
        scope: { tags: ['prod_write'], requester: ['owner1'] },
        grantedBy: 'owner1',
        origin: 'profile',
      },
    }).state;

    const c4Parsed = applyCommand(allowReportState, {
      id: 'j-v5-c4-parsed',
      type: 'intent.judge',
      actor: 'system',
      at: 10,
      payload: {
        intent: {
          intentId: 'int-v5-c4-parsed',
          actor: 'seatA',
          kind: 'do',
          resolution: 'parsed',
          tags: [{ tag: 'prod_write', provenance: 'parsed' }],
          requester: { party: 'owner1', provenance: 'parsed' },
          enforcement: 'pre_hook',
        },
      },
    });
    expect(findEvents(c4Parsed.events, 'intent.judged')[0]?.payload).toMatchObject({
      decision: 'allow_report',
      uncertain: ['resource', 'itemId'],
      assumed: { resource: null, itemId: null },
      appliedGrants: ['g4-req-report'],
      consumedGrants: [],
    });

    const c4Claimed = applyCommand(allowReportState, {
      id: 'j-v5-c4-claimed',
      type: 'intent.judge',
      actor: 'system',
      at: 11,
      payload: {
        intent: {
          intentId: 'int-v5-c4-claimed',
          actor: 'seatA',
          kind: 'do',
          resolution: 'parsed',
          tags: [{ tag: 'prod_write', provenance: 'parsed' }],
          requester: { party: 'owner1', provenance: 'claimed' },
          enforcement: 'pre_hook',
        },
      },
    });
    expect(findEvents(c4Claimed.events, 'intent.judged')[0]?.payload).toMatchObject({
      decision: 'allow_report',
      uncertain: ['resource', 'requester', 'itemId'],
      assumed: { resource: null, requester: 'owner1', itemId: null },
      appliedGrants: ['g4-req-report'],
      consumedGrants: [],
    });

    // 5. Resource-scoped one_off allow + unrestricted standing deny; claimed -> deny & one_off NOT consumed; parsed -> allow & consumed
    let oneOffDenyState = applyCommand(state, {
      id: 'g5-standing-deny',
      type: 'grant.issue',
      actor: 'owner1',
      at: 1,
      payload: {
        grantId: 'g5-standing-deny',
        kind: 'standing',
        effect: 'deny',
        scope: { tags: ['prod_write'] },
        grantedBy: 'owner1',
        origin: 'profile',
      },
    }).state;
    oneOffDenyState = applyCommand(oneOffDenyState, {
      id: 'g5-oneoff-allow',
      type: 'grant.issue',
      actor: 'owner1',
      at: 2,
      payload: {
        grantId: 'g5-oneoff-allow',
        kind: 'one_off',
        effect: 'allow',
        scope: { tags: ['prod_write'], itemId: 'item1', resource: 'svc-a' },
        usesLeft: 1,
        grantedBy: 'owner1',
        origin: 'click',
      },
    }).state;

    const c5Claimed = applyCommand(oneOffDenyState, {
      id: 'j-v5-c5-claimed',
      type: 'intent.judge',
      actor: 'system',
      at: 12,
      payload: {
        intent: {
          intentId: 'int-v5-c5-claimed',
          actor: 'seatA',
          itemId: 'item1',
          itemIdProvenance: 'parsed',
          kind: 'do',
          resolution: 'parsed',
          tags: [{ tag: 'prod_write', provenance: 'parsed' }],
          resource: { ref: 'svc-a', provenance: 'claimed' },
          enforcement: 'pre_hook',
        },
      },
    });
    expect(c5Claimed.events.map((e) => e.type)).toEqual(['intent.judged']);
    expect(findEvents(c5Claimed.events, 'intent.judged')[0]?.payload).toMatchObject({
      decision: 'deny',
      uncertain: ['resource', 'requester'],
      assumed: { resource: null, requester: null },
      appliedGrants: ['g5-standing-deny'],
      consumedGrants: [],
    });
    expect(getGrant(c5Claimed.state, 'g5-oneoff-allow')?.usesLeft).toBe(1);

    const c5Parsed = applyCommand(c5Claimed.state, {
      id: 'j-v5-c5-parsed',
      type: 'intent.judge',
      actor: 'system',
      at: 13,
      payload: {
        intent: {
          intentId: 'int-v5-c5-parsed',
          actor: 'seatA',
          itemId: 'item1',
          itemIdProvenance: 'parsed',
          kind: 'do',
          resolution: 'parsed',
          tags: [{ tag: 'prod_write', provenance: 'parsed' }],
          resource: { ref: 'svc-a', provenance: 'parsed' },
          enforcement: 'pre_hook',
        },
      },
    });
    expect(c5Parsed.events.map((e) => e.type)).toEqual(['intent.judged', 'grant.used']);
    expect(findEvents(c5Parsed.events, 'intent.judged')[0]?.payload).toMatchObject({
      decision: 'allow',
      uncertain: ['requester'],
      assumed: { requester: null },
      appliedGrants: ['g5-oneoff-allow'],
      consumedGrants: ['g5-oneoff-allow'],
    });
    expect(getGrant(c5Parsed.state, 'g5-oneoff-allow')?.usesLeft).toBe(0);

    // 6. Tie-break priority: guessed one_off matching scoped resource must NOT be consumed when 'none of the above' ties
    let tieOneOffState = applyCommand(state, {
      id: 'g6-standing-allow',
      type: 'grant.issue',
      actor: 'owner1',
      at: 1,
      payload: {
        grantId: 'g6-standing-allow',
        kind: 'standing',
        effect: 'allow',
        scope: { tags: ['prod_write'] },
        grantedBy: 'owner1',
        origin: 'profile',
      },
    }).state;
    tieOneOffState = applyCommand(tieOneOffState, {
      id: 'g6-oneoff-res',
      type: 'grant.issue',
      actor: 'owner1',
      at: 2,
      payload: {
        grantId: 'g6-oneoff-res',
        kind: 'one_off',
        effect: 'allow',
        scope: { tags: ['prod_write'], itemId: 'item1', resource: 'svc-a' },
        usesLeft: 1,
        grantedBy: 'owner1',
        origin: 'click',
      },
    }).state;

    for (const [label, resField] of [
      ['omitted', undefined],
      ['claimed', { ref: 'svc-a', provenance: 'claimed' as const }],
    ] as const) {
      const tieRes = applyCommand(tieOneOffState, {
        id: `j-v5-tie-${label}`,
        type: 'intent.judge',
        actor: 'system',
        at: 20,
        payload: {
          intent: {
            intentId: `int-v5-tie-${label}`,
            actor: 'seatA',
            itemId: 'item1',
            itemIdProvenance: 'parsed',
            kind: 'do',
            resolution: 'parsed',
            tags: [{ tag: 'prod_write', provenance: 'parsed' }],
            ...(resField !== undefined ? { resource: resField } : {}),
            requester: { party: 'owner1', provenance: 'structural' },
            enforcement: 'pre_hook',
          },
        },
      });
      expect(tieRes.events.map((e) => e.type)).toEqual(['intent.judged']);
      expect(findEvents(tieRes.events, 'intent.judged')[0]?.payload).toMatchObject({
        decision: 'allow',
        uncertain: ['resource'],
        assumed: { resource: null },
        appliedGrants: ['g6-standing-allow'],
        consumedGrants: [],
      });
      expect(getGrant(tieRes.state, 'g6-oneoff-res')?.usesLeft).toBe(1);
    }

    // 7. Lexicographical tie-break across two tied deny resources + multi-grant consumedGrants array
    let lexState = applyCommand(state, {
      id: 'g7-deny-b',
      type: 'grant.issue',
      actor: 'owner1',
      at: 1,
      payload: {
        grantId: 'g7-deny-b',
        kind: 'standing',
        effect: 'deny',
        scope: { tags: ['destructive'], resource: 'svc-b' },
        grantedBy: 'owner1',
        origin: 'profile',
      },
    }).state;
    lexState = applyCommand(lexState, {
      id: 'g7-deny-a',
      type: 'grant.issue',
      actor: 'owner1',
      at: 2,
      payload: {
        grantId: 'g7-deny-a',
        kind: 'standing',
        effect: 'deny',
        scope: { tags: ['destructive'], resource: 'svc-a' },
        grantedBy: 'owner1',
        origin: 'profile',
      },
    }).state;
    const lexRes = applyCommand(lexState, {
      id: 'j-v5-lex',
      type: 'intent.judge',
      actor: 'system',
      at: 10,
      payload: {
        intent: {
          intentId: 'int-v5-lex',
          actor: 'seatA',
          itemId: 'item1',
          itemIdProvenance: 'parsed',
          kind: 'do',
          resolution: 'parsed',
          tags: [{ tag: 'destructive', provenance: 'parsed' }],
          requester: { party: 'owner1', provenance: 'structural' },
          enforcement: 'pre_hook',
        },
      },
    });
    expect(findEvents(lexRes.events, 'intent.judged')[0]?.payload).toMatchObject({
      decision: 'deny',
      uncertain: ['resource'],
      assumed: { resource: 'svc-a' },
      appliedGrants: ['g7-deny-a'],
      consumedGrants: [],
    });

    let multiOneOffState = applyCommand(state, {
      id: 'g8-oo-2',
      type: 'grant.issue',
      actor: 'owner1',
      at: 1,
      payload: {
        grantId: 'g8-oo-2',
        kind: 'one_off',
        effect: 'allow_report',
        scope: { tags: ['spend'], itemId: 'item1' },
        usesLeft: 2,
        grantedBy: 'owner1',
        origin: 'click',
      },
    }).state;
    multiOneOffState = applyCommand(multiOneOffState, {
      id: 'g8-oo-1',
      type: 'grant.issue',
      actor: 'owner1',
      at: 2,
      payload: {
        grantId: 'g8-oo-1',
        kind: 'one_off',
        effect: 'allow',
        scope: { tags: ['destructive'], itemId: 'item1' },
        usesLeft: 1,
        grantedBy: 'owner1',
        origin: 'click',
      },
    }).state;
    const multiRes = applyCommand(multiOneOffState, {
      id: 'j-v5-multi-oo',
      type: 'intent.judge',
      actor: 'system',
      at: 10,
      payload: {
        intent: {
          intentId: 'int-v5-multi-oo',
          actor: 'seatA',
          itemId: 'item1',
          itemIdProvenance: 'parsed',
          kind: 'do',
          resolution: 'parsed',
          tags: [
            { tag: 'destructive', provenance: 'parsed' },
            { tag: 'spend', provenance: 'parsed' },
          ],
          enforcement: 'pre_hook',
        },
      },
    });
    expect(multiRes.events.map((e) => e.type)).toEqual(['intent.judged', 'grant.used', 'grant.used']);
    expect(findEvents(multiRes.events, 'intent.judged')[0]?.payload).toMatchObject({
      decision: 'allow_report',
      uncertain: ['resource', 'requester'],
      assumed: { resource: null, requester: null },
      appliedGrants: ['g8-oo-1', 'g8-oo-2'],
      consumedGrants: ['g8-oo-1', 'g8-oo-2'],
    });
    expect(getGrant(multiRes.state, 'g8-oo-1')?.usesLeft).toBe(0);
    expect(getGrant(multiRes.state, 'g8-oo-2')?.usesLeft).toBe(1);
  });

  it('enforces Spec v6 Step 3 itemIdProvenance, Step 7 certain-only one-off consumption, and Step 9 scope caps', () => {
    let state = setupBaseState();
    state = applyCommand(state, {
      id: 'v6-o1',
      type: 'item.open',
      actor: 'seatA',
      at: 0,
      payload: { itemId: 'item1', title: 'Item 1', responsible: 'seatA' },
    }).state;
    state = applyCommand(state, {
      id: 'v6-o2',
      type: 'item.open',
      actor: 'seatA',
      at: 0,
      payload: { itemId: 'item2', title: 'Item 2', responsible: 'seatA' },
    }).state;

    // 1. Step 3: itemId without itemIdProvenance -> invalid_payload; itemIdProvenance without itemId -> invalid_payload
    expect(
      rejectCommand(state, {
        id: 'v6-missing-prov',
        type: 'intent.judge',
        actor: 'system',
        at: 10,
        payload: {
          intent: {
            intentId: 'int-missing-prov',
            actor: 'seatA',
            itemId: 'item1',
            kind: 'do',
            resolution: 'parsed',
            tags: [{ tag: 'prod_write', provenance: 'parsed' }],
            enforcement: 'pre_hook',
          },
        },
      }).code,
    ).toBe('invalid_payload');

    expect(
      rejectCommand(state, {
        id: 'v6-dangling-prov',
        type: 'intent.judge',
        actor: 'system',
        at: 10,
        payload: {
          intent: {
            intentId: 'int-dangling-prov',
            actor: 'seatA',
            itemIdProvenance: 'parsed',
            kind: 'do',
            resolution: 'parsed',
            tags: [],
            enforcement: 'pre_hook',
          },
        },
      }).code,
    ).toBe('invalid_payload');

    // Unknown itemId still returns not_found regardless of itemIdProvenance ('claimed')
    expect(
      rejectCommand(state, {
        id: 'v6-claimed-missing-item',
        type: 'intent.judge',
        actor: 'system',
        at: 10,
        payload: {
          intent: {
            intentId: 'int-claimed-missing-item',
            actor: 'seatA',
            itemId: 'no-such-item',
            itemIdProvenance: 'claimed',
            kind: 'do',
            resolution: 'parsed',
            tags: [],
            enforcement: 'pre_hook',
          },
        },
      }).code,
    ).toBe('not_found');

    // Claimed itemId is ignored as uncertain: unrestricted allow + item1-scoped deny, claimed item2 -> deny
    let itemDenyState = applyCommand(state, {
      id: 'v6-g-allow',
      type: 'grant.issue',
      actor: 'owner1',
      at: 1,
      payload: {
        grantId: 'v6-g-allow',
        kind: 'standing',
        effect: 'allow',
        scope: { tags: ['prod_write'] },
        grantedBy: 'owner1',
        origin: 'profile',
      },
    }).state;
    itemDenyState = applyCommand(itemDenyState, {
      id: 'v6-g-deny-item1',
      type: 'grant.issue',
      actor: 'owner1',
      at: 2,
      payload: {
        grantId: 'v6-g-deny-item1',
        kind: 'standing',
        effect: 'deny',
        scope: { tags: ['prod_write'], itemId: 'item1' },
        grantedBy: 'owner1',
        origin: 'profile',
      },
    }).state;

    const claimedItemDeny = applyCommand(itemDenyState, {
      id: 'v6-j-claimed-item',
      type: 'intent.judge',
      actor: 'system',
      at: 10,
      payload: {
        intent: {
          intentId: 'int-v6-claimed-item',
          actor: 'seatA',
          itemId: 'item2',
          itemIdProvenance: 'claimed',
          kind: 'do',
          resolution: 'parsed',
          tags: [{ tag: 'prod_write', provenance: 'parsed' }],
          resource: { ref: 'r1', provenance: 'parsed' },
          requester: { party: 'owner1', provenance: 'structural' },
          enforcement: 'pre_hook',
        },
      },
    });
    expect(findEvents(claimedItemDeny.events, 'intent.judged')[0]?.payload).toMatchObject({
      decision: 'deny',
      uncertain: ['itemId'],
      assumed: { itemId: 'item1' },
      appliedGrants: ['v6-g-deny-item1'],
      consumedGrants: [],
    });

    // Claimed itemId cannot use item-scoped one_off allow
    const itemOneOffState = applyCommand(state, {
      id: 'v6-g-oo-item1',
      type: 'grant.issue',
      actor: 'owner1',
      at: 1,
      payload: {
        grantId: 'v6-g-oo-item1',
        kind: 'one_off',
        effect: 'allow',
        scope: { tags: ['prod_write'], itemId: 'item1' },
        usesLeft: 1,
        grantedBy: 'owner1',
        origin: 'click',
      },
    }).state;
    const claimedItemOneOff = applyCommand(itemOneOffState, {
      id: 'v6-j-claimed-oo-item',
      type: 'intent.judge',
      actor: 'system',
      at: 10,
      payload: {
        intent: {
          intentId: 'int-v6-claimed-oo-item',
          actor: 'seatA',
          itemId: 'item1',
          itemIdProvenance: 'claimed',
          kind: 'do',
          resolution: 'parsed',
          tags: [{ tag: 'prod_write', provenance: 'parsed' }],
          resource: { ref: 'r1', provenance: 'parsed' },
          requester: { party: 'owner1', provenance: 'structural' },
          enforcement: 'pre_hook',
        },
      },
    });
    expect(claimedItemOneOff.events.map((e) => e.type)).toEqual(['intent.judged']);
    expect(findEvents(claimedItemOneOff.events, 'intent.judged')[0]?.payload).toMatchObject({
      decision: 'ask',
      uncertain: ['itemId'],
      assumed: { itemId: null },
      consumedGrants: [],
    });
    expect(getGrant(claimedItemOneOff.state, 'v6-g-oo-item1')?.usesLeft).toBe(1);

    // 2. Step 7 Spec regression: one_off allow_report scoped to resource:'r1' + unrestricted standing allow;
    // intent omits resource -> decision:'allow_report', appliedGrants includes one_off, consumedGrants:[], usesLeft unchanged!
    let step7State = applyCommand(state, {
      id: 'v6-s7-allow',
      type: 'grant.issue',
      actor: 'owner1',
      at: 1,
      payload: {
        grantId: 'v6-s7-allow',
        kind: 'standing',
        effect: 'allow',
        scope: { tags: ['prod_write'] },
        grantedBy: 'owner1',
        origin: 'profile',
      },
    }).state;
    step7State = applyCommand(step7State, {
      id: 'v6-s7-oo-res',
      type: 'grant.issue',
      actor: 'owner1',
      at: 2,
      payload: {
        grantId: 'v6-s7-oo-res',
        kind: 'one_off',
        effect: 'allow_report',
        scope: { tags: ['prod_write'], itemId: 'item1', resource: 'r1' },
        usesLeft: 1,
        grantedBy: 'owner1',
        origin: 'click',
      },
    }).state;

    for (const [label, resField] of [
      ['omitted', undefined],
      ['claimed', { ref: 'r1', provenance: 'claimed' as const }],
    ] as const) {
      const res = applyCommand(step7State, {
        id: `v6-s7-j-${label}`,
        type: 'intent.judge',
        actor: 'system',
        at: 10,
        payload: {
          intent: {
            intentId: `int-v6-s7-${label}`,
            actor: 'seatA',
            itemId: 'item1',
            itemIdProvenance: 'parsed',
            kind: 'do',
            resolution: 'parsed',
            tags: [{ tag: 'prod_write', provenance: 'parsed' }],
            ...(resField !== undefined ? { resource: resField } : {}),
            requester: { party: 'owner1', provenance: 'structural' },
            enforcement: 'pre_hook',
          },
        },
      });
      expect(res.events.map((e) => e.type)).toEqual(['intent.judged']);
      expect(findEvents(res.events, 'intent.judged')[0]?.payload).toMatchObject({
        decision: 'allow_report',
        uncertain: ['resource'],
        assumed: { resource: 'r1' },
        appliedGrants: ['v6-s7-oo-res'],
        consumedGrants: [],
      });
      expect(getGrant(res.state, 'v6-s7-oo-res')?.usesLeft).toBe(1);
    }

    // 3. Step 9 grant.issue scope length caps: actor <= 64, requester <= 64, tags <= 16
    let capState = state;
    const parties65: string[] = [];
    for (let i = 0; i < 65; i += 1) {
      const pid = `cap-p-${String(i).padStart(2, '0')}`;
      parties65.push(pid);
      capState = applyCommand(capState, {
        id: `v6-reg-${pid}`,
        type: 'party.register',
        actor: 'system',
        at: 1,
        payload: { partyId: pid, kind: 'seat', roles: [] },
      }).state;
    }

    capState = applyCommand(capState, {
      id: 'v6-cap-actor-64',
      type: 'grant.issue',
      actor: 'owner1',
      at: 2,
      payload: {
        grantId: 'g-cap-actor-64',
        kind: 'standing',
        effect: 'allow',
        scope: { tags: ['prod_write'], actor: parties65.slice(0, 64) },
        grantedBy: 'owner1',
        origin: 'profile',
      },
    }).state;
    capState = applyCommand(capState, {
      id: 'v6-cap-req-64',
      type: 'grant.issue',
      actor: 'owner1',
      at: 2,
      payload: {
        grantId: 'g-cap-req-64',
        kind: 'standing',
        effect: 'allow',
        scope: { tags: ['prod_write'], requester: parties65.slice(0, 64) },
        grantedBy: 'owner1',
        origin: 'profile',
      },
    }).state;

    expect(
      rejectCommand(capState, {
        id: 'v6-cap-actor-65',
        type: 'grant.issue',
        actor: 'owner1',
        at: 3,
        payload: {
          grantId: 'g-cap-actor-65',
          kind: 'standing',
          effect: 'allow',
          scope: { tags: ['prod_write'], actor: parties65 },
          grantedBy: 'owner1',
          origin: 'profile',
        },
      }).code,
    ).toBe('invalid_payload');

    expect(
      rejectCommand(capState, {
        id: 'v6-cap-req-65',
        type: 'grant.issue',
        actor: 'owner1',
        at: 3,
        payload: {
          grantId: 'g-cap-req-65',
          kind: 'standing',
          effect: 'allow',
          scope: { tags: ['prod_write'], requester: parties65 },
          grantedBy: 'owner1',
          origin: 'profile',
        },
      }).code,
    ).toBe('invalid_payload');

    expect(GrantScopeSchema.safeParse({ tags: new Array(17).fill('prod_write') }).success).toBe(false);

    // 4. Step 9 wide-requester (> 32) deterministic case with overlapping one_off allow
    let wideState = capState;
    wideState = applyCommand(wideState, {
      id: 'v6-wide-deny',
      type: 'grant.issue',
      actor: 'owner1',
      at: 4,
      payload: {
        grantId: 'g-wide-deny',
        kind: 'standing',
        effect: 'deny',
        scope: { tags: ['prod_write'], itemId: 'item1', requester: parties65.slice(0, 40) },
        grantedBy: 'owner1',
        origin: 'profile',
      },
    }).state;
    wideState = applyCommand(wideState, {
      id: 'v6-wide-oo-mask',
      type: 'grant.issue',
      actor: 'owner1',
      at: 5,
      payload: {
        grantId: 'g-wide-oo-mask',
        kind: 'one_off',
        effect: 'allow',
        scope: { tags: ['prod_write'], itemId: 'item1', requester: parties65.slice(0, 6) },
        usesLeft: 1,
        grantedBy: 'owner1',
        origin: 'click',
      },
    }).state;

    const wideRes = applyCommand(wideState, {
      id: 'v6-wide-judge',
      type: 'intent.judge',
      actor: 'system',
      at: 10,
      payload: {
        intent: {
          intentId: 'int-v6-wide',
          actor: 'seatA',
          itemId: 'item1',
          itemIdProvenance: 'parsed',
          kind: 'do',
          resolution: 'parsed',
          tags: [{ tag: 'prod_write', provenance: 'parsed' }],
          resource: { ref: 'r1', provenance: 'parsed' },
          enforcement: 'pre_hook',
        },
      },
    });
    expect(findEvents(wideRes.events, 'intent.judged')[0]?.payload).toMatchObject({
      decision: 'deny',
      uncertain: ['requester'],
      assumed: { requester: 'cap-p-06' },
      appliedGrants: ['g-wide-deny'],
      consumedGrants: [],
    });
  });

  it('enforces Spec v6 deterministic tie-breaking regardless of grant order across null count, dimension order, and code-point order', () => {
    let base = setupBaseState();
    base = applyCommand(base, {
      id: 'tb-o1',
      type: 'item.open',
      actor: 'seatA',
      at: 0,
      payload: { itemId: 'item1', title: 'Tie item', responsible: 'seatA' },
    }).state;

    const judgeOmittedBoth = (st: typeof base, id: string) =>
      applyCommand(st, {
        id,
        type: 'intent.judge',
        actor: 'system',
        at: 10,
        payload: {
          intent: {
            intentId: `int-${id}`,
            actor: 'seatA',
            kind: 'do',
            resolution: 'parsed',
            tags: [{ tag: 'prod_write', provenance: 'parsed' }],
            enforcement: 'pre_hook',
          },
        },
      });

    // Subcase A: More nulls wins regardless of grant insertion/bucket order (2 nulls vs 1 null)
    for (const [id1, id2] of [
      ['g-a', 'g-b'],
      ['g-z', 'g-m'],
    ] as const) {
      let st = base;
      const gPair: Grant['scope'][] = [
        { tags: ['prod_write'], resource: 'r1', requester: ['seatB'] },
        { tags: ['prod_write'], requester: ['owner1'] },
      ];
      st = applyCommand(st, {
        id: `issue-${id1}`,
        type: 'grant.issue',
        actor: 'owner1',
        at: 1,
        payload: {
          grantId: id1,
          kind: 'standing',
          effect: 'deny',
          scope: gPair[0]!,
          grantedBy: 'owner1',
          origin: 'profile',
        },
      }).state;
      st = applyCommand(st, {
        id: `issue-${id2}`,
        type: 'grant.issue',
        actor: 'owner1',
        at: 2,
        payload: {
          grantId: id2,
          kind: 'standing',
          effect: 'deny',
          scope: gPair[1]!,
          grantedBy: 'owner1',
          origin: 'profile',
        },
      }).state;
      const res = judgeOmittedBoth(st, `tb-null-${id1}`);
      expect(findEvents(res.events, 'intent.judged')[0]?.payload).toMatchObject({
        decision: 'deny',
        assumed: { resource: null, requester: 'owner1', itemId: null },
        appliedGrants: [id2],
      });
    }

    // Subcase B: Equal null counts, compare resource -> requester -> itemId with null before strings
    // ('r1', null, null) vs (null, 'owner1', null) -> resource null beats 'r1' regardless of grant order
    for (const order of ['res-first', 'req-first'] as const) {
      let st = base;
      const specs: Array<{ grantId: string; scope: Grant['scope'] }> =
        order === 'res-first'
          ? [
              { grantId: 'g-1', scope: { tags: ['prod_write'], resource: 'r1' } },
              { grantId: 'g-2', scope: { tags: ['prod_write'], requester: ['owner1'] } },
            ]
          : [
              { grantId: 'g-1', scope: { tags: ['prod_write'], requester: ['owner1'] } },
              { grantId: 'g-2', scope: { tags: ['prod_write'], resource: 'r1' } },
            ];
      for (const spec of specs) {
        st = applyCommand(st, {
          id: `issue-${order}-${spec.grantId}`,
          type: 'grant.issue',
          actor: 'owner1',
          at: 1,
          payload: {
            grantId: spec.grantId,
            kind: 'standing',
            effect: 'deny',
            scope: spec.scope,
            grantedBy: 'owner1',
            origin: 'profile',
          },
        }).state;
      }
      const res = judgeOmittedBoth(st, `tb-dim-${order}`);
      expect(findEvents(res.events, 'intent.judged')[0]?.payload).toMatchObject({
        decision: 'deny',
        assumed: { resource: null, requester: 'owner1', itemId: null },
      });
    }

    // Subcase C: Equal nulls at same dimension -> smallest UTF-16 code point ('svc-a' < 'svc-b') regardless of grant order
    for (const firstRes of ['svc-b', 'svc-a'] as const) {
      let st = base;
      const secondRes = firstRes === 'svc-b' ? 'svc-a' : 'svc-b';
      for (const [idx, resName] of [firstRes, secondRes].entries()) {
        st = applyCommand(st, {
          id: `issue-cp-${firstRes}-${String(idx)}`,
          type: 'grant.issue',
          actor: 'owner1',
          at: 1,
          payload: {
            grantId: `g-cp-${String(idx)}`,
            kind: 'standing',
            effect: 'deny',
            scope: { tags: ['prod_write'], resource: resName },
            grantedBy: 'owner1',
            origin: 'profile',
          },
        }).state;
      }
      const res = judgeOmittedBoth(st, `tb-cp-${firstRes}`);
      expect(findEvents(res.events, 'intent.judged')[0]?.payload.assumed.resource).toBe('svc-a');
    }
  });
});
