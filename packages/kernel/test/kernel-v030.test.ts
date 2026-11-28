import { describe, expect, it } from 'vitest';
import {
  EMPTY_BODY_SHA256,
  KERNEL_VERSION,
  decide,
  evolve,
  getGrant,
  getParty,
  getSignal,
  initialState,
  type Command,
  type Intent,
  type State,
} from '../src/index.js';

function applyAll(state: State, commands: readonly Command[]): State {
  let cur = state;
  for (const cmd of commands) {
    const d = decide(cur, cmd);
    if (!d.ok) {
      throw new Error(`Command '${cmd.id}' (${cmd.type}) rejected: ${d.rejection.code}: ${d.rejection.message}`);
    }
    for (const ev of d.events) {
      cur = evolve(cur, ev);
    }
  }
  return cur;
}

function baseState(): State {
  return applyAll(initialState(), [
    {
      id: 'pol-1',
      type: 'policy.apply',
      actor: 'system',
      at: 1000,
      payload: {
        version: 'prof-v1',
        params: {
          archiveAfterMs: 86_400_000,
          reopenWindowMs: 3_600_000,
          defaultClaimWindowMs: 14_400_000,
        },
      },
    },
    {
      id: 'reg-owner',
      type: 'party.register',
      actor: 'system',
      at: 1000,
      payload: { partyId: 'owner', kind: 'seat', roles: ['owner'] },
    },
    {
      id: 'reg-triage',
      type: 'party.register',
      actor: 'system',
      at: 1000,
      payload: { partyId: 'triage', kind: 'seat', roles: ['triage'] },
    },
    {
      id: 'reg-worker',
      type: 'party.register',
      actor: 'system',
      at: 1000,
      payload: { partyId: 'worker', kind: 'seat', roles: [] },
    },
    {
      id: 'reg-ext',
      type: 'party.register',
      actor: 'system',
      at: 1000,
      payload: { partyId: 'ext-alice', kind: 'external', roles: [] },
    },
  ]);
}

const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);

describe('Kernel 0.3.0 primitives (K1, K3, K4, K5, K6)', () => {
  it('exports KERNEL_VERSION 0.5.0', () => {
    expect(KERNEL_VERSION).toBe('0.5.0');
  });

  it('K3: updates party roles with rev tracking, forbids external roles, and guards the last owner', () => {
    let s = baseState();
    expect(getParty(s, 'owner')?.rev).toBe(1);
    expect(getParty(s, 'worker')?.rev).toBe(1);

    // Removing the last owner must be rejected
    const removeLastOwner = decide(s, {
      id: 'set-1',
      type: 'party.setRoles',
      actor: 'system',
      at: 2000,
      payload: { partyId: 'owner', roles: [] },
    });
    expect(removeLastOwner.ok).toBe(false);
    if (!removeLastOwner.ok) {
      expect(removeLastOwner.rejection.code).toBe('invalid_state');
    }

    // External party cannot be granted roles
    const extRole = decide(s, {
      id: 'set-ext',
      type: 'party.setRoles',
      actor: 'system',
      at: 2000,
      payload: { partyId: 'ext-alice', roles: ['owner'] },
    });
    expect(extRole.ok).toBe(false);
    if (!extRole.ok) {
      expect(extRole.rejection.code).toBe('invalid_state');
    }

    // Non-system actor requires expectedRev; wrong rev is stale
    const noRev = decide(s, {
      id: 'set-no-rev',
      type: 'party.setRoles',
      actor: 'owner',
      at: 2000,
      payload: { partyId: 'worker', roles: ['owner'] },
    });
    expect(noRev.ok).toBe(false);
    if (!noRev.ok) {
      expect(noRev.rejection.code).toBe('invalid_payload');
    }

    const staleRev = decide(s, {
      id: 'set-stale',
      type: 'party.setRoles',
      actor: 'owner',
      at: 2000,
      expectedRev: 99,
      payload: { partyId: 'worker', roles: ['owner'] },
    });
    expect(staleRev.ok).toBe(false);
    if (!staleRev.ok) {
      expect(staleRev.rejection.code).toBe('stale');
    }

    // Non-owner party is forbidden
    const forbidden = decide(s, {
      id: 'set-forbid',
      type: 'party.setRoles',
      actor: 'worker',
      at: 2000,
      expectedRev: 1,
      payload: { partyId: 'worker', roles: ['owner'] },
    });
    expect(forbidden.ok).toBe(false);
    if (!forbidden.ok) {
      expect(forbidden.rejection.code).toBe('forbidden');
    }

    // Add owner role to worker, then removing owner role from original owner succeeds!
    s = applyAll(s, [
      {
        id: 'set-add-owner',
        type: 'party.setRoles',
        actor: 'owner',
        at: 2000,
        expectedRev: 1,
        payload: { partyId: 'worker', roles: ['owner'] },
      },
      {
        id: 'set-rm-old-owner',
        type: 'party.setRoles',
        actor: 'system',
        at: 2001,
        payload: { partyId: 'owner', roles: ['triage'] },
      },
    ]);
    expect(getParty(s, 'worker')?.rev).toBe(2);
    expect(getParty(s, 'worker')?.roles).toEqual(['owner']);
    expect(getParty(s, 'owner')?.rev).toBe(2);
    expect(getParty(s, 'owner')?.roles).toEqual(['triage']);

    // Unchanged roles rejected
    const unchanged = decide(s, {
      id: 'set-same',
      type: 'party.setRoles',
      actor: 'system',
      at: 2002,
      payload: { partyId: 'owner', roles: ['triage'] },
    });
    expect(unchanged.ok).toBe(false);
    if (!unchanged.ok) {
      expect(unchanged.rejection.code).toBe('invalid_state');
    }
  });

  it('K1 & K6: enforces signal.triage invariants (policy version, rev, attached items, redacted tickets, re-triage after revise) and click/reaction contentTypes', () => {
    // Reject signal.triage before policy.apply
    let sEmpty = applyAll(initialState(), [
      {
        id: 'rec-pre',
        type: 'signal.record',
        actor: 'system',
        at: 1000,
        payload: {
          skeleton: {
            signalId: 'web:click-1',
            source: 'web',
            sourceId: 'click-1',
            channel: { id: 'ch-1', kind: 'dm' },
            sender: { ref: 'u1', kind: 'human' },
            sentAt: 1000,
            refs: { mentions: [] },
            contentType: 'click',
            bodyHash: EMPTY_BODY_SHA256,
            bodyBytes: 0,
          },
        },
      },
    ]);
    const prePolicy = decide(sEmpty, {
      id: 'tri-pre',
      type: 'signal.triage',
      actor: 'system',
      at: 1001,
      payload: {
        signalId: 'web:click-1',
        signalRev: 1,
        profileVersion: 'v1',
        disposition: 'ignored',
        action: 'noop',
        ruleId: 'builtin:noop',
        items: [],
        facts: { tickets: [], guards: [] },
      },
    });
    expect(prePolicy.ok).toBe(false);
    if (!prePolicy.ok) {
      expect(prePolicy.rejection.code).toBe('invalid_state');
    }

    // Record text and reaction signals
    let s = applyAll(baseState(), [
      {
        id: 'rec-1',
        type: 'signal.record',
        actor: 'system',
        at: 2000,
        payload: {
          skeleton: {
            signalId: 'web:m1',
            source: 'web',
            sourceId: 'm1',
            channel: { id: 'ch-1', kind: 'dm' },
            sender: { ref: 'u1', kind: 'human' },
            sentAt: 2000,
            refs: { mentions: [] },
            contentType: 'text',
            bodyHash: HASH_A,
            bodyBytes: 12,
          },
        },
      },
      {
        id: 'rec-react',
        type: 'signal.record',
        actor: 'system',
        at: 2005,
        payload: {
          skeleton: {
            signalId: 'web:r1',
            source: 'web',
            sourceId: 'r1',
            channel: { id: 'ch-1', kind: 'dm' },
            sender: { ref: 'u1', kind: 'human' },
            sentAt: 2005,
            refs: { replyTo: 'm1', mentions: [] },
            contentType: 'reaction',
            bodyHash: EMPTY_BODY_SHA256,
            bodyBytes: 0,
          },
        },
      },
      {
        id: 'open-1',
        type: 'item.open',
        actor: 'system',
        at: 2010,
        payload: {
          itemId: 'item-1',
          title: 'Test item',
          responsible: 'triage',
        },
      },
    ]);

    // Wrong profileVersion -> stale
    const wrongProf = decide(s, {
      id: 'tri-wrong-prof',
      type: 'signal.triage',
      actor: 'system',
      at: 2011,
      payload: {
        signalId: 'web:m1',
        signalRev: 1,
        profileVersion: 'prof-stale',
        disposition: 'inbox',
        action: 'inbox',
        ruleId: 'r-inbox',
        items: [],
        facts: { tickets: [], guards: [] },
      },
    });
    expect(wrongProf.ok).toBe(false);
    if (!wrongProf.ok) {
      expect(wrongProf.rejection.code).toBe('stale');
    }

    // disposition 'attached' with item that does NOT yet have signal attached -> invalid_state
    const unattached = decide(s, {
      id: 'tri-unattached',
      type: 'signal.triage',
      actor: 'system',
      at: 2012,
      payload: {
        signalId: 'web:m1',
        signalRev: 1,
        profileVersion: 'prof-v1',
        disposition: 'attached',
        action: 'coalesced',
        ruleId: 'r-coalesce',
        items: ['item-1'],
        facts: { tickets: ['T-192'], guards: [] },
      },
    });
    expect(unattached.ok).toBe(false);
    if (!unattached.ok) {
      expect(unattached.rejection.code).toBe('invalid_state');
    }

    // Attach signal first, then signal.triage succeeds
    s = applyAll(s, [
      {
        id: 'att-1',
        type: 'item.attachSignal',
        actor: 'system',
        at: 2013,
        payload: { itemId: 'item-1', signal: 'web:m1' },
      },
      {
        id: 'tri-1',
        type: 'signal.triage',
        actor: 'system',
        at: 2014,
        payload: {
          signalId: 'web:m1',
          signalRev: 1,
          profileVersion: 'prof-v1',
          disposition: 'attached',
          action: 'coalesced',
          ruleId: 'r-coalesce',
          items: ['item-1'],
          facts: { tickets: ['T-192'], guards: [] },
        },
      },
    ]);
    expect(getSignal(s, 'web:m1')?.triagedAtRev).toBe(1);

    // Duplicate triage at same rev -> already_exists
    const dupTri = decide(s, {
      id: 'tri-dup',
      type: 'signal.triage',
      actor: 'system',
      at: 2015,
      payload: {
        signalId: 'web:m1',
        signalRev: 1,
        profileVersion: 'prof-v1',
        disposition: 'attached',
        action: 'coalesced',
        ruleId: 'r-coalesce',
        items: ['item-1'],
        facts: { tickets: ['T-192'], guards: [] },
      },
    });
    expect(dupTri.ok).toBe(false);
    if (!dupTri.ok) {
      expect(dupTri.rejection.code).toBe('already_exists');
    }

    // After signal.revise (rev=2), triage at rev=2 succeeds!
    s = applyAll(s, [
      {
        id: 'rev-1',
        type: 'signal.revise',
        actor: 'system',
        at: 2020,
        expectedRev: 1,
        payload: { signalId: 'web:m1', bodyHash: HASH_B, bodyBytes: 15 },
      },
      {
        id: 'tri-2',
        type: 'signal.triage',
        actor: 'system',
        at: 2021,
        payload: {
          signalId: 'web:m1',
          signalRev: 2,
          profileVersion: 'prof-v1',
          disposition: 'attached',
          action: 'coalesced',
          ruleId: 'r-coalesce',
          items: ['item-1'],
          facts: { tickets: ['T-192', 'ENG-99'], guards: [] },
        },
      },
    ]);
    expect(getSignal(s, 'web:m1')?.triagedAtRev).toBe(2);

    // Redacted signal CANNOT record body-derived tickets (I12)
    s = applyAll(s, [
      {
        id: 'red-r1',
        type: 'signal.redact',
        actor: 'system',
        at: 2030,
        payload: { signalId: 'web:r1', reason: 'recalled_at_source' },
      },
    ]);
    const redactedWithTickets = decide(s, {
      id: 'tri-red-leak',
      type: 'signal.triage',
      actor: 'system',
      at: 2031,
      payload: {
        signalId: 'web:r1',
        signalRev: 1,
        profileVersion: 'prof-v1',
        disposition: 'ignored',
        action: 'redacted',
        ruleId: 'builtin:redacted',
        items: [],
        facts: { tickets: ['SECRET-1'], guards: [] },
      },
    });
    expect(redactedWithTickets.ok).toBe(false);
    if (!redactedWithTickets.ok) {
      expect(redactedWithTickets.rejection.code).toBe('invalid_state');
    }

    // Redacted signal with empty tickets is allowed
    s = applyAll(s, [
      {
        id: 'tri-red-clean',
        type: 'signal.triage',
        actor: 'system',
        at: 2032,
        payload: {
          signalId: 'web:r1',
          signalRev: 1,
          profileVersion: 'prof-v1',
          disposition: 'ignored',
          action: 'redacted',
          ruleId: 'builtin:redacted',
          items: [],
          facts: { tickets: [], guards: [] },
        },
      },
    ]);
    expect(getSignal(s, 'web:r1')?.triagedAtRev).toBe(1);
    sEmpty = s;
    expect(sEmpty.policy?.version).toBe('prof-v1');
  });

  it('K4 & K5: intent.judged carries intent, and intent.judgeBatch is order-independent (1 use per batch, 0 uses on any ask/deny)', () => {
    const s0 = applyAll(baseState(), [
      {
        id: 'item-batch',
        type: 'item.open',
        actor: 'system',
        at: 2000,
        payload: { itemId: 'item-b', title: 'Batch item', responsible: 'worker' },
      },
      // One-off grant G (usesLeft=1) covers both resA and resB (unscoped resource) on item-b
      {
        id: 'grant-oneoff',
        type: 'grant.issue',
        actor: 'system',
        at: 2001,
        payload: {
          grantId: 'g-oneoff',
          kind: 'one_off',
          effect: 'allow',
          scope: { tags: ['prod_write'], itemId: 'item-b' },
          usesLeft: 1,
          grantedBy: 'owner',
          origin: 'click',
        },
      },
      // Standing allow ONLY on resB (Fable's exact order-dependency counterexample!)
      {
        id: 'grant-standing-b',
        type: 'grant.issue',
        actor: 'system',
        at: 2002,
        payload: {
          grantId: 'g-stand-b',
          kind: 'standing',
          effect: 'allow',
          scope: { tags: ['prod_write'], resource: 'res-b' },
          grantedBy: 'owner',
          origin: 'profile',
        },
      },
    ]);

    const intentA: Intent = {
      intentId: 'int-a',
      actor: 'worker',
      itemId: 'item-b',
      itemIdProvenance: 'structural',
      kind: 'do',
      resolution: 'parsed',
      tags: [{ tag: 'prod_write', provenance: 'parsed' }],
      resource: { ref: 'res-a', provenance: 'parsed' },
      enforcement: 'pre_hook',
    };
    const intentB: Intent = {
      intentId: 'int-b',
      actor: 'worker',
      itemId: 'item-b',
      itemIdProvenance: 'structural',
      kind: 'do',
      resolution: 'parsed',
      tags: [{ tag: 'prod_write', provenance: 'parsed' }],
      resource: { ref: 'res-b', provenance: 'parsed' },
      enforcement: 'pre_hook',
    };
    const intentCAsk: Intent = {
      intentId: 'int-c',
      actor: 'worker',
      itemId: 'item-b',
      itemIdProvenance: 'structural',
      kind: 'do',
      resolution: 'parsed',
      tags: [{ tag: 'destructive', provenance: 'parsed' }],
      resource: { ref: 'res-c', provenance: 'parsed' },
      enforcement: 'pre_hook',
    };

    // Single judge (K4) carries full intent in event payload
    const singleDec = decide(s0, {
      id: 'judge-single',
      type: 'intent.judge',
      actor: 'system',
      at: 3000,
      payload: { intent: intentA },
    });
    expect(singleDec.ok).toBe(true);
    if (singleDec.ok) {
      const judged = singleDec.events[0];
      expect(judged?.type).toBe('intent.judged');
      if (judged?.type === 'intent.judged') {
        expect(judged.payload.intent).toEqual(intentA);
      }
    }

    // Batch [A, B] vs [B, A]: BOTH must allow and consume g-oneoff exactly ONCE!
    const decAB = decide(s0, {
      id: 'batch-ab',
      type: 'intent.judgeBatch',
      actor: 'system',
      at: 3000,
      payload: { batchId: 'b-ab', intents: [intentA, intentB] },
    });
    const decBA = decide(s0, {
      id: 'batch-ba',
      type: 'intent.judgeBatch',
      actor: 'system',
      at: 3000,
      payload: { batchId: 'b-ba', intents: [intentB, intentA] },
    });
    expect(decAB.ok).toBe(true);
    expect(decBA.ok).toBe(true);
    if (decAB.ok && decBA.ok) {
      expect(decAB.events.map((e) => e.type)).toEqual([
        'intent.judged',
        'intent.judged',
        'grant.used',
      ]);
      expect(decBA.events.map((e) => e.type)).toEqual([
        'intent.judged',
        'intent.judged',
        'grant.used',
      ]);
      const ev0 = decAB.events[0];
      if (ev0?.type === 'intent.judged') {
        expect(ev0.payload.batch).toEqual({ id: 'b-ab', index: 0, size: 2, aggregate: 'allow' });
        expect(ev0.payload.intent).toEqual(intentA);
      }
      let sAfter = s0;
      for (const ev of decAB.events) {
        sAfter = evolve(sAfter, ev);
      }
      expect(getGrant(sAfter, 'g-oneoff')?.usesLeft).toBe(0);
    }

    // Batch [A, C(ask)]: aggregate is 'ask', ZERO grant.used events, g-oneoff stays usesLeft=1!
    const decAC = decide(s0, {
      id: 'batch-ac',
      type: 'intent.judgeBatch',
      actor: 'system',
      at: 3000,
      payload: { batchId: 'b-ac', intents: [intentA, intentCAsk] },
    });
    expect(decAC.ok).toBe(true);
    if (decAC.ok) {
      expect(decAC.events.map((e) => e.type)).toEqual(['intent.judged', 'intent.judged']);
      for (const ev of decAC.events) {
        if (ev.type === 'intent.judged') {
          expect(ev.payload.batch?.aggregate).toBe('ask');
          expect(ev.payload.consumedGrants).toEqual([]);
        }
      }
      let sAfter = s0;
      for (const ev of decAC.events) {
        sAfter = evolve(sAfter, ev);
      }
      expect(getGrant(sAfter, 'g-oneoff')?.usesLeft).toBe(1);
    }

    // Mismatched actor in batch -> invalid_payload
    const mismatch = decide(s0, {
      id: 'batch-mismatch',
      type: 'intent.judgeBatch',
      actor: 'system',
      at: 3000,
      payload: {
        batchId: 'b-bad',
        intents: [intentA, { ...intentB, actor: 'triage' }],
      },
    });
    expect(mismatch.ok).toBe(false);
    if (!mismatch.ok) {
      expect(mismatch.rejection.code).toBe('invalid_payload');
    }
  });
});
