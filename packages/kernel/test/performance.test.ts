import { describe, expect, it } from 'vitest';
import { decide, evolve, initialState, type Event } from '../src/index.js';
import { DEFAULT_POLICY_PARAMS, findEvents } from './helpers.js';

function buildHierarchyEvents(obligationCount: number): Event[] {
  const events: Event[] = [
    {
      type: 'policy.applied',
      v: 1,
      at: 0,
      causedBy: 'p0',
      actor: 'system',
      payload: { version: 'v1', params: DEFAULT_POLICY_PARAMS },
    },
    {
      type: 'party.registered',
      v: 1,
      at: 0,
      causedBy: 'r0',
      actor: 'system',
      payload: { partyId: 'd0', kind: 'seat', roles: ['owner'] },
    },
    {
      type: 'party.registered',
      v: 1,
      at: 0,
      causedBy: 'r1',
      actor: 'system',
      payload: { partyId: 'd1', kind: 'seat', roles: [] },
    },
    {
      type: 'party.registered',
      v: 1,
      at: 0,
      causedBy: 'r2',
      actor: 'system',
      payload: { partyId: 'd2', kind: 'seat', roles: [] },
    },
    {
      type: 'item.opened',
      v: 1,
      at: 0,
      causedBy: 'i0',
      actor: 'd0',
      payload: {
        itemId: 'item-perf',
        title: 'Perf item',
        responsible: 'd0',
        signals: [],
      },
    },
  ];

  const debtors = ['d0', 'd1', 'd2'] as const;
  for (let i = 0; i < obligationCount; i += 1) {
    const id = `ob-${String(i)}`;
    const parent = i > 0 ? `ob-${String(Math.floor((i - 1) / 4))}` : undefined;
    const debtor = debtors[i % 3]!;
    const creditor = debtors[(i + 1) % 3]!;
    events.push({
      type: 'obligation.created',
      v: 1,
      at: i + 1,
      causedBy: `c-${String(i)}`,
      actor: 'd0',
      payload: {
        obligationId: id,
        itemId: 'item-perf',
        debtor,
        creditor,
        owes: 'result',
        claimWindowMs: 3000,
        ladder: [],
        ...(parent !== undefined ? { parent } : {}),
      },
    });
  }

  // Close leaves-to-root so parent stopwatches actively toggle back on and off
  for (let i = obligationCount - 1; i >= 0; i -= 1) {
    events.push({
      type: 'obligation.closed',
      v: 1,
      at: obligationCount + (obligationCount - i) + 10,
      causedBy: `s-${String(i)}`,
      actor: 'system',
      payload: {
        obligationId: `ob-${String(i)}`,
        outcome: {
          kind: 'verified',
          evidence: { kind: 'step_exit_zero', ref: `ref-${String(i)}` },
        },
      },
    });
  }

  return events;
}

const PERF_REPEAT_RUNS = 5;

function minOfRuns<T>(runs: number, fn: (attempt: number) => { readonly ms: number; readonly value: T }): {
  readonly minMs: number;
  readonly lastValue: T;
} {
  let minMs = Infinity;
  let lastValue: T | undefined;
  for (let attempt = 0; attempt < runs; attempt += 1) {
    const out = fn(attempt);
    if (out.ms < minMs) {
      minMs = out.ms;
    }
    lastValue = out.value;
  }
  return { minMs, lastValue: lastValue as T };
}

function replayAll(events: readonly Event[]): number {
  const t0 = performance.now();
  let state = initialState();
  for (let i = 0; i < events.length; i += 1) {
    state = evolve(state, events[i]!);
  }
  const elapsed = performance.now() - t0;
  expect(state.lastTickAt).toBeNull();
  return elapsed;
}

describe('Performance floor (Spec Section 7)', () => {
  it('replays 5000 obligations with parent-child links in under 2 seconds with sub-quadratic scaling', () => {
    const warmupEvents = buildHierarchyEvents(200);
    replayAll(warmupEvents);

    const events1000 = buildHierarchyEvents(1000);
    const events5000 = buildHierarchyEvents(5000);

    const t1000 = minOfRuns(PERF_REPEAT_RUNS, () => ({ ms: replayAll(events1000), value: undefined })).minMs;
    const t5000 = minOfRuns(PERF_REPEAT_RUNS, () => ({ ms: replayAll(events5000), value: undefined })).minMs;

    expect(t5000).toBeLessThan(2000);
    // 5x obligations (10,000+ events vs 2,000+ events): quadratic would be >= 25x; linear is ~5x.
    const ratio = t5000 / Math.max(t1000, 5);
    expect(ratio).toBeLessThan(12);
  });

  it('judges intents across 500 grants (each with 64 requesters, half one-off) in under 50 ms (Spec v6 5.4 Step 9)', () => {
    const baseEvents: Event[] = [
      {
        type: 'policy.applied',
        v: 1,
        at: 0,
        causedBy: 'p0',
        actor: 'system',
        payload: { version: 'v1', params: DEFAULT_POLICY_PARAMS },
      },
      {
        type: 'party.registered',
        v: 1,
        at: 0,
        causedBy: 'reg-owner',
        actor: 'system',
        payload: { partyId: 'owner1', kind: 'seat', roles: ['owner'] },
      },
      {
        type: 'party.registered',
        v: 1,
        at: 0,
        causedBy: 'reg-seat',
        actor: 'system',
        payload: { partyId: 'seatA', kind: 'seat', roles: [] },
      },
    ];

    const allReqs: string[] = [];
    for (let i = 0; i < 128; i += 1) {
      const partyId = `req-${String(i).padStart(3, '0')}`;
      allReqs.push(partyId);
      baseEvents.push({
        type: 'party.registered',
        v: 1,
        at: 0,
        causedBy: `reg-q-${String(i)}`,
        actor: 'system',
        payload: { partyId, kind: 'seat', roles: [] },
      });
    }
    for (let i = 0; i < 250; i += 1) {
      baseEvents.push({
        type: 'item.opened',
        v: 1,
        at: 0,
        causedBy: `open-m-${String(i)}`,
        actor: 'seatA',
        payload: {
          itemId: `item-${String(i).padStart(3, '0')}`,
          title: `Item ${String(i)}`,
          responsible: 'seatA',
          signals: [],
        },
      });
    }

    let baseState = initialState();
    for (const ev of baseEvents) {
      baseState = evolve(baseState, ev);
    }

    // Warm up JIT before measuring
    const warmup = decide(baseState, {
      id: 'j-warmup',
      type: 'intent.judge',
      actor: 'system',
      at: 5,
      payload: {
        intent: {
          intentId: 'int-warmup',
          actor: 'seatA',
          kind: 'do',
          resolution: 'parsed',
          tags: [{ tag: 'prod_write', provenance: 'parsed' }],
          resource: { ref: 'claimed-r', provenance: 'claimed' },
          enforcement: 'pre_hook',
        },
      },
    });
    expect(warmup.ok).toBe(true);

    const slice64 = (start: number): string[] => {
      const out: string[] = [];
      for (let k = 0; k < 64; k += 1) {
        out.push(allReqs[(start + k) % 128]!);
      }
      return out;
    };

    // Shape 1: 500 grants (250 standing + 250 one_off), EVERY grant with 64 requesters, all 3 fields uncertain
    let state1 = baseState;
    for (let i = 0; i < 250; i += 1) {
      const isDeny = i === 125;
      state1 = evolve(state1, {
        type: 'grant.issued',
        v: 1,
        at: 10,
        causedBy: `gi-st-${String(i)}`,
        actor: 'owner1',
        payload: {
          grantId: `g-st-${String(i)}`,
          kind: 'standing',
          effect: isDeny ? 'deny' : i % 2 === 0 ? 'allow_report' : 'ask',
          scope: {
            tags: ['prod_write'],
            resource: `res-${String(i).padStart(3, '0')}`,
            requester: isDeny ? allReqs.slice(64, 128) : slice64(i),
            itemId: `item-${String(i).padStart(3, '0')}`,
          },
          grantedBy: 'owner1',
          origin: 'profile',
        },
      });
    }
    for (let i = 0; i < 250; i += 1) {
      state1 = evolve(state1, {
        type: 'grant.issued',
        v: 1,
        at: 10,
        causedBy: `gi-oo-${String(i)}`,
        actor: 'owner1',
        payload: {
          grantId: `g-oo-${String(i)}`,
          kind: 'one_off',
          effect: i % 2 === 0 ? 'allow' : 'allow_report',
          scope: {
            tags: i === 125 ? ['destructive'] : ['destructive', 'prod_write'],
            resource: `res-${String(i).padStart(3, '0')}`,
            requester: i === 125 ? allReqs.slice(0, 64) : slice64(i + 1),
            itemId: `item-${String(i).padStart(3, '0')}`,
          },
          usesLeft: 1,
          grantedBy: 'owner1',
          origin: 'click',
        },
      });
    }

    const { minMs: elapsed1Ms, lastValue: res1 } = minOfRuns(PERF_REPEAT_RUNS, () => {
      const t0 = performance.now();
      const value = decide(state1, {
        id: 'j-500-shape1',
        type: 'intent.judge',
        actor: 'system',
        at: 20,
        payload: {
          intent: {
            intentId: 'int-500-shape1',
            actor: 'seatA',
            kind: 'do',
            resolution: 'parsed',
            tags: [
              { tag: 'prod_write', provenance: 'parsed' },
              { tag: 'destructive', provenance: 'parsed' },
            ],
            resource: { ref: 'benign-res', provenance: 'claimed' },
            enforcement: 'pre_hook',
          },
        },
      });
      return { ms: performance.now() - t0, value };
    });

    expect(res1.ok).toBe(true);
    if (res1.ok) {
      expect(findEvents(res1.events, 'intent.judged')[0]?.payload).toMatchObject({
        decision: 'deny',
        uncertain: ['resource', 'requester', 'itemId'],
        assumed: { resource: 'res-125', requester: 'req-064', itemId: 'item-125' },
        consumedGrants: [],
      });
    }
    expect(elapsed1Ms).toBeLessThan(50);

    // Shape 2: 500 grants (250 standing + 250 one_off), EVERY grant with 64 requesters, all colliding on shared resource + item-000
    let state2 = baseState;
    for (let i = 0; i < 250; i += 1) {
      const start = i % 36; // covers req-000 .. req-098 across the 250 one_offs
      state2 = evolve(state2, {
        type: 'grant.issued',
        v: 1,
        at: 10,
        causedBy: `s2-oo-${String(i)}`,
        actor: 'owner1',
        payload: {
          grantId: `g2-oo-${String(i)}`,
          kind: 'one_off',
          effect: 'allow',
          scope: {
            tags: ['prod_write'],
            resource: 'shared-res',
            requester: allReqs.slice(start, start + 64),
            itemId: 'item-000',
          },
          usesLeft: 1,
          grantedBy: 'owner1',
          origin: 'click',
        },
      });
    }
    for (let i = 0; i < 250; i += 1) {
      const isDeny = i === 125;
      const start = isDeny ? 60 : i % 60;
      state2 = evolve(state2, {
        type: 'grant.issued',
        v: 1,
        at: 10,
        causedBy: `s2-st-${String(i)}`,
        actor: 'owner1',
        payload: {
          grantId: `g2-st-${String(i)}`,
          kind: 'standing',
          effect: isDeny ? 'deny' : 'allow_report',
          scope: {
            tags: ['prod_write'],
            resource: 'shared-res',
            requester: allReqs.slice(start, start + 64),
            itemId: 'item-000',
          },
          grantedBy: 'owner1',
          origin: 'profile',
        },
      });
    }

    const { minMs: elapsed2Ms, lastValue: res2 } = minOfRuns(PERF_REPEAT_RUNS, () => {
      const t1 = performance.now();
      const value = decide(state2, {
        id: 'j-500-shape2',
        type: 'intent.judge',
        actor: 'system',
        at: 20,
        payload: {
          intent: {
            intentId: 'int-500-shape2',
            actor: 'seatA',
            itemId: 'item-000',
            itemIdProvenance: 'parsed',
            kind: 'do',
            resolution: 'parsed',
            tags: [{ tag: 'prod_write', provenance: 'parsed' }],
            resource: { ref: 'other-res', provenance: 'claimed' },
            enforcement: 'pre_hook',
          },
        },
      });
      return { ms: performance.now() - t1, value };
    });

    expect(res2.ok).toBe(true);
    if (res2.ok) {
      expect(findEvents(res2.events, 'intent.judged')[0]?.payload).toMatchObject({
        decision: 'deny',
        uncertain: ['resource', 'requester'],
        assumed: { resource: 'shared-res', requester: 'req-099' },
        consumedGrants: [],
      });
    }
    expect(elapsed2Ms).toBeLessThan(50);
  });

  it('judges worst-case 500 one-off grants on the same item with 64 shared requesters and ~30% distinct resources in under 100 ms (Spec v7 5.4 Step 9)', () => {
    const baseEvents: Event[] = [
      {
        type: 'policy.applied',
        v: 1,
        at: 0,
        causedBy: 'p0',
        actor: 'system',
        payload: { version: 'v1', params: DEFAULT_POLICY_PARAMS },
      },
      {
        type: 'party.registered',
        v: 1,
        at: 0,
        causedBy: 'reg-owner',
        actor: 'system',
        payload: { partyId: 'owner1', kind: 'seat', roles: ['owner'] },
      },
      {
        type: 'party.registered',
        v: 1,
        at: 0,
        causedBy: 'reg-seat',
        actor: 'system',
        payload: { partyId: 'seatA', kind: 'seat', roles: [] },
      },
    ];

    const sharedReqs: string[] = [];
    for (let i = 0; i < 64; i += 1) {
      const partyId = `wc-req-${String(i).padStart(3, '0')}`;
      sharedReqs.push(partyId);
      baseEvents.push({
        type: 'party.registered',
        v: 1,
        at: 0,
        causedBy: `wc-reg-${String(i)}`,
        actor: 'system',
        payload: { partyId, kind: 'seat', roles: [] },
      });
    }
    baseEvents.push({
      type: 'item.opened',
      v: 1,
      at: 0,
      causedBy: 'wc-item-0',
      actor: 'seatA',
      payload: {
        itemId: 'wc-item-000',
        title: 'Worst-case item',
        responsible: 'seatA',
        signals: [],
      },
    });

    let state = initialState();
    for (const ev of baseEvents) {
      state = evolve(state, ev);
    }

    // Warm up JIT
    const warmup = decide(state, {
      id: 'wc-warmup',
      type: 'intent.judge',
      actor: 'system',
      at: 5,
      payload: {
        intent: {
          intentId: 'wc-int-warmup',
          actor: 'seatA',
          kind: 'do',
          resolution: 'parsed',
          tags: [{ tag: 'prod_write', provenance: 'parsed' }],
          enforcement: 'pre_hook',
        },
      },
    });
    expect(warmup.ok).toBe(true);

    // 500 one_off grants on the same item, same 64 requesters, ~30% (150) each with a distinct resource
    for (let i = 0; i < 500; i += 1) {
      state = evolve(state, {
        type: 'grant.issued',
        v: 1,
        at: 10,
        causedBy: `wc-gi-${String(i)}`,
        actor: 'owner1',
        payload: {
          grantId: `wc-g-${String(i)}`,
          kind: 'one_off',
          effect: i % 2 === 0 ? 'allow' : 'allow_report',
          scope: {
            tags: ['prod_write', 'destructive'],
            requester: sharedReqs,
            itemId: 'wc-item-000',
            ...(i < 150 ? { resource: `wc-res-${String(i).padStart(3, '0')}` } : {}),
          },
          usesLeft: 1,
          grantedBy: 'owner1',
          origin: 'click',
        },
      });
    }

    const { minMs: elapsedAllMs, lastValue: resAllUncertain } = minOfRuns(PERF_REPEAT_RUNS, () => {
      const tA0 = performance.now();
      const value = decide(state, {
        id: 'wc-judge-all-uncertain',
        type: 'intent.judge',
        actor: 'system',
        at: 20,
        payload: {
          intent: {
            intentId: 'wc-int-1',
            actor: 'seatA',
            kind: 'do',
            resolution: 'parsed',
            tags: [
              { tag: 'prod_write', provenance: 'parsed' },
              { tag: 'destructive', provenance: 'parsed' },
            ],
            enforcement: 'pre_hook',
          },
        },
      });
      return { ms: performance.now() - tA0, value };
    });
    expect(resAllUncertain.ok).toBe(true);
    if (resAllUncertain.ok) {
      expect(findEvents(resAllUncertain.events, 'intent.judged')[0]?.payload).toMatchObject({
        decision: 'ask',
        uncertain: ['resource', 'requester', 'itemId'],
        consumedGrants: [],
      });
    }
    expect(elapsedAllMs).toBeLessThan(100);

    const { minMs: elapsedItemCertainMs, lastValue: resItemCertain } = minOfRuns(
      PERF_REPEAT_RUNS,
      () => {
        const tB0 = performance.now();
        const value = decide(state, {
          id: 'wc-judge-item-certain',
          type: 'intent.judge',
          actor: 'system',
          at: 20,
          payload: {
            intent: {
              intentId: 'wc-int-2',
              actor: 'seatA',
              itemId: 'wc-item-000',
              itemIdProvenance: 'parsed',
              kind: 'do',
              resolution: 'parsed',
              tags: [
                { tag: 'prod_write', provenance: 'parsed' },
                { tag: 'destructive', provenance: 'parsed' },
              ],
              enforcement: 'pre_hook',
            },
          },
        });
        return { ms: performance.now() - tB0, value };
      },
    );
    expect(resItemCertain.ok).toBe(true);
    if (resItemCertain.ok) {
      expect(findEvents(resItemCertain.events, 'intent.judged')[0]?.payload).toMatchObject({
        decision: 'ask',
        uncertain: ['resource', 'requester'],
        consumedGrants: [],
      });
    }
    console.log(
      `[perf] kernel_v7_worst_one_off_all_uncertain_min_ms=${elapsedAllMs.toFixed(1)} kernel_v7_worst_one_off_item_certain_min_ms=${elapsedItemCertainMs.toFixed(1)}`,
    );
    expect(elapsedItemCertainMs).toBeLessThan(100);
  });

  it('judges an intent with 3 uncertain fields each having over 100 distinct values across 500 grants in under 50 ms (Spec v7 5.4 Step 9)', () => {
    let baseEvents: Event[] = [
      {
        type: 'policy.applied',
        v: 1,
        at: 0,
        causedBy: 'p0',
        actor: 'system',
        payload: { version: 'v1', params: DEFAULT_POLICY_PARAMS },
      },
      {
        type: 'party.registered',
        v: 1,
        at: 0,
        causedBy: 'reg-owner',
        actor: 'system',
        payload: { partyId: 'owner1', kind: 'seat', roles: ['owner'] },
      },
      {
        type: 'party.registered',
        v: 1,
        at: 0,
        causedBy: 'reg-seat',
        actor: 'system',
        payload: { partyId: 'seatA', kind: 'seat', roles: [] },
      },
      {
        type: 'party.registered',
        v: 1,
        at: 0,
        causedBy: 'reg-req-deny',
        actor: 'system',
        payload: { partyId: 'req-deny', kind: 'seat', roles: [] },
      },
      {
        type: 'item.opened',
        v: 1,
        at: 0,
        causedBy: 'open-deny',
        actor: 'seatA',
        payload: {
          itemId: 'item-deny',
          title: 'Item deny',
          responsible: 'seatA',
          signals: [],
        },
      },
    ];

    for (let i = 0; i < 320; i += 1) {
      baseEvents.push({
        type: 'party.registered',
        v: 1,
        at: 0,
        causedBy: `reg-q-${String(i)}`,
        actor: 'system',
        payload: { partyId: `req-${String(i)}`, kind: 'seat', roles: [] },
      });
    }
    for (let i = 0; i < 160; i += 1) {
      baseEvents.push({
        type: 'item.opened',
        v: 1,
        at: 0,
        causedBy: `open-m-${String(i)}`,
        actor: 'seatA',
        payload: {
          itemId: `item-${String(i)}`,
          title: `Item ${String(i)}`,
          responsible: 'seatA',
          signals: [],
        },
      });
    }

    let state = initialState();
    for (const ev of baseEvents) {
      state = evolve(state, ev);
    }

    const warmup = decide(state, {
      id: 'j-warmup-100x3',
      type: 'intent.judge',
      actor: 'system',
      at: 5,
      payload: {
        intent: {
          intentId: 'int-warmup-100x3',
          actor: 'seatA',
          kind: 'do',
          resolution: 'parsed',
          tags: [{ tag: 'prod_write', provenance: 'parsed' }],
          resource: { ref: 'claimed-r', provenance: 'claimed' },
          enforcement: 'pre_hook',
        },
      },
    });
    expect(warmup.ok).toBe(true);

    // 500 active grants spanning 341 resources x 321 requesters x 161 items (>17M Cartesian triples)
    const grantEvents: Event[] = [];
    for (let i = 0; i < 180; i += 1) {
      grantEvents.push({
        type: 'grant.issued',
        v: 1,
        at: 10,
        causedBy: `gi-r-${String(i)}`,
        actor: 'owner1',
        payload: {
          grantId: `g-r-${String(i)}`,
          kind: 'standing',
          effect: 'allow_report',
          scope: { tags: ['prod_write'], resource: `res-r-${String(i)}` },
          grantedBy: 'owner1',
          origin: 'profile',
        },
      });
    }
    for (let i = 0; i < 160; i += 1) {
      grantEvents.push({
        type: 'grant.issued',
        v: 1,
        at: 10,
        causedBy: `gi-q-${String(i)}`,
        actor: 'owner1',
        payload: {
          grantId: `g-q-${String(i)}`,
          kind: 'standing',
          effect: 'ask',
          scope: { tags: ['spend'], requester: [`req-${String(i)}`] },
          grantedBy: 'owner1',
          origin: 'profile',
        },
      });
    }
    for (let i = 0; i < 159; i += 1) {
      grantEvents.push({
        type: 'grant.issued',
        v: 1,
        at: 10,
        causedBy: `gi-oo-${String(i)}`,
        actor: 'owner1',
        payload: {
          grantId: `g-oo-${String(i)}`,
          kind: 'one_off',
          effect: 'allow',
          scope: {
            tags: ['destructive'],
            resource: `res-oo-${String(i)}`,
            requester: [`req-${String(160 + i)}`],
            itemId: `item-${String(i)}`,
          },
          usesLeft: 1,
          grantedBy: 'owner1',
          origin: 'click',
        },
      });
    }
    grantEvents.push({
      type: 'grant.issued',
      v: 1,
      at: 10,
      causedBy: 'gi-deny',
      actor: 'owner1',
      payload: {
        grantId: 'g-deny',
        kind: 'standing',
        effect: 'deny',
        scope: {
          tags: ['prod_write'],
          resource: 'res-deny',
          requester: ['req-deny'],
          itemId: 'item-deny',
        },
        grantedBy: 'owner1',
        origin: 'profile',
      },
    });
    expect(grantEvents).toHaveLength(500);

    for (const ev of grantEvents) {
      state = evolve(state, ev);
    }

    const { minMs: elapsedMs, lastValue: res } = minOfRuns(PERF_REPEAT_RUNS, () => {
      const t0 = performance.now();
      const value = decide(state, {
        id: 'j-500-100x3',
        type: 'intent.judge',
        actor: 'system',
        at: 20,
        payload: {
          intent: {
            intentId: 'int-500-100x3',
            actor: 'seatA',
            kind: 'do',
            resolution: 'parsed',
            tags: [
              { tag: 'prod_write', provenance: 'parsed' },
              { tag: 'destructive', provenance: 'parsed' },
            ],
            resource: { ref: 'benign-res', provenance: 'claimed' },
            enforcement: 'pre_hook',
          },
        },
      });
      return { ms: performance.now() - t0, value };
    });

    expect(res.ok).toBe(true);
    if (res.ok) {
      const judged = findEvents(res.events, 'intent.judged')[0];
      expect(judged?.payload).toMatchObject({
        decision: 'deny',
        uncertain: ['resource', 'requester', 'itemId'],
        assumed: { resource: 'res-deny', requester: 'req-deny', itemId: 'item-deny' },
        consumedGrants: [],
      });
    }
    expect(elapsedMs).toBeLessThan(50);

    // Also guard the shared-resource / distinct-requester 500-grant shape
    let sharedState = initialState();
    baseEvents = baseEvents.slice(0, 5);
    for (let i = 0; i < 500; i += 1) {
      baseEvents.push({
        type: 'party.registered',
        v: 1,
        at: 0,
        causedBy: `reg-sq-${String(i)}`,
        actor: 'system',
        payload: { partyId: `sreq-${String(i)}`, kind: 'seat', roles: [] },
      });
    }
    for (const ev of baseEvents) {
      sharedState = evolve(sharedState, ev);
    }
    for (let i = 0; i < 500; i += 1) {
      sharedState = evolve(sharedState, {
        type: 'grant.issued',
        v: 1,
        at: 10,
        causedBy: `gi-sq-${String(i)}`,
        actor: 'owner1',
        payload: {
          grantId: `g-sq-${String(i)}`,
          kind: 'standing',
          effect: i === 250 ? 'deny' : 'allow_report',
          scope: {
            tags: ['prod_write'],
            resource: 'shared-res',
            requester: [`sreq-${String(i)}`],
          },
          grantedBy: 'owner1',
          origin: 'profile',
        },
      });
    }

    const { minMs: elapsedSharedMs, lastValue: sharedRes } = minOfRuns(PERF_REPEAT_RUNS, () => {
      const tShared0 = performance.now();
      const value = decide(sharedState, {
        id: 'j-500-shared-100x3',
        type: 'intent.judge',
        actor: 'system',
        at: 20,
        payload: {
          intent: {
            intentId: 'int-500-shared-100x3',
            actor: 'seatA',
            kind: 'do',
            resolution: 'parsed',
            tags: [{ tag: 'prod_write', provenance: 'parsed' }],
            resource: { ref: 'shared-res', provenance: 'parsed' },
            enforcement: 'pre_hook',
          },
        },
      });
      return { ms: performance.now() - tShared0, value };
    });
    expect(sharedRes.ok).toBe(true);
    if (sharedRes.ok) {
      expect(findEvents(sharedRes.events, 'intent.judged')[0]?.payload.assumed).toEqual({
        requester: 'sreq-250',
        itemId: null,
      });
    }
    console.log(
      `[perf] kernel_v7_3uncertain_100x3_min_ms=${elapsedMs.toFixed(1)} kernel_v7_3uncertain_shared_min_ms=${elapsedSharedMs.toFixed(1)}`,
    );
    expect(elapsedSharedMs).toBeLessThan(50);
  });

  it('replays 200k signal.recorded events in under 10 seconds and keeps signal.record decide+evolve under 1 ms at 200k signals (Spec 003 Section 1)', () => {
    const hash = 'a'.repeat(64);
    const events: Event[] = [];
    for (let i = 0; i < 200_000; i += 1) {
      const sourceId = `om_perf_${String(i).padStart(6, '0')}`;
      events.push({
        type: 'signal.recorded',
        v: 1,
        at: 1_700_000_000_000 + i,
        causedBy: `sig:v1ledger:${sourceId}:rec`,
        actor: 'system',
        payload: {
          skeleton: {
            signalId: `v1ledger:${sourceId}`,
            source: 'v1ledger',
            sourceId,
            channel: { id: 'oc_perf_chat', kind: 'group' },
            sender: { ref: 'ou_perf_u1', kind: 'human', org: 'ten_perf' },
            sentAt: 1_700_000_000_000 + i,
            refs: { mentions: [] },
            contentType: 'text',
            bodyHash: hash,
            bodyBytes: 32,
          },
        },
      });
    }

    // Warm up JIT
    let warmupState = initialState();
    for (let i = 0; i < 200; i += 1) {
      warmupState = evolve(warmupState, events[i]!);
    }

    const { minMs: replayMs, lastValue: replayedState } = minOfRuns(PERF_REPEAT_RUNS, () => {
      const tReplay0 = performance.now();
      let cur = initialState();
      for (let i = 0; i < events.length; i += 1) {
        cur = evolve(cur, events[i]!);
      }
      return { ms: performance.now() - tReplay0, value: cur };
    });
    expect(replayMs).toBeLessThan(10_000);

    // Amortized decide + evolve at >= 200,000 signals in state (minimum of 5 batches x 500 signal.record commands)
    let state = replayedState;
    const sampleCount = 500;
    const { minMs: minBatchMs } = minOfRuns(PERF_REPEAT_RUNS, (attempt) => {
      const offset = 200_000 + attempt * sampleCount;
      const tDecide0 = performance.now();
      for (let i = 0; i < sampleCount; i += 1) {
        const sourceId = `om_perf_${String(offset + i).padStart(6, '0')}`;
        const signalId = `v1ledger:${sourceId}`;
        const res = decide(state, {
          id: `sig:${signalId}:rec`,
          type: 'signal.record',
          actor: 'system',
          at: 1_700_001_000_000 + attempt * sampleCount + i,
          payload: {
            skeleton: {
              signalId,
              source: 'v1ledger',
              sourceId,
              channel: { id: 'oc_perf_chat', kind: 'group' },
              sender: { ref: 'ou_perf_u1', kind: 'human', org: 'ten_perf' },
              sentAt: 1_700_001_000_000 + attempt * sampleCount + i,
              refs: { mentions: [] },
              contentType: 'text',
              bodyHash: hash,
              bodyBytes: 32,
            },
          },
        });
        expect(res.ok).toBe(true);
        if (res.ok) {
          for (const ev of res.events) {
            state = evolve(state, ev);
          }
        }
      }
      return { ms: performance.now() - tDecide0, value: undefined };
    });
    const perSignalMs = minBatchMs / sampleCount;
    console.log(
      `[perf] kernel_200k_signal_replay_min_ms=${replayMs.toFixed(1)} kernel_at_200k_decide_evolve_min_ms=${perSignalMs.toFixed(4)}`,
    );
    expect(perSignalMs).toBeLessThan(1);
  });
});
