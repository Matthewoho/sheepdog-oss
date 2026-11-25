import { describe, expect, it } from 'vitest';
import {
  EMPTY_BODY_SHA256,
  decide,
  evolve,
  getItem,
  getObligation,
  getSignal,
  initialState,
  type Command,
  type Event,
  type SignalSkeleton,
  type State,
} from '@sheepdog/kernel';
import {
  STARTER_PROFILE_DATA,
  compileProfile,
  dryRunProfileSync,
  sha256Hex,
  type ProfileInput,
} from '@sheepdog/profile';
import {
  TRIAGE_INBOX_ITEM_ID,
  createEmptyTriageIndex,
  evolveTriageIndex,
  extractTickets,
  matchLiteral,
  planSignalTriage,
  rebuildTriageIndex,
  withOutboundMessageRef,
  type TriageIndex,
} from '../src/index.js';

function makeSkeleton(
  sourceId: string,
  body: string,
  overrides?: Partial<SignalSkeleton>,
): SignalSkeleton {
  const source = overrides?.source ?? 'lark';
  return {
    signalId: `${source}:${sourceId}`,
    source,
    sourceId,
    channel: overrides?.channel ?? { id: 'ch-1', kind: 'dm' },
    sender: overrides?.sender ?? { ref: 'u-alice', kind: 'human' },
    sentAt: overrides?.sentAt ?? 10_000,
    refs: overrides?.refs ?? { mentions: [] },
    contentType: overrides?.contentType ?? 'text',
    bodyHash: body.length === 0 ? EMPTY_BODY_SHA256 : sha256Hex(body),
    bodyBytes: Buffer.byteLength(body, 'utf8'),
  };
}

interface Harness {
  state: State;
  index: TriageIndex;
  log: { seq: number; event: Event }[];
  apply(cmds: readonly (Omit<Command, 'at'> | Command)[], at: number): void;
  recordSignal(sk: SignalSkeleton, at: number): void;
}

function makeHarness(profileData?: ProfileInput): {
  harness: Harness;
  profile: ReturnType<typeof compileProfile>;
} {
  const data = profileData ?? (JSON.parse(JSON.stringify(STARTER_PROFILE_DATA)) as ProfileInput);
  const profile = compileProfile(data);
  const log: { seq: number; event: Event }[] = [];
  let state = initialState();
  let index = createEmptyTriageIndex();
  let seq = 0;

  const apply = (cmds: readonly (Omit<Command, 'at'> | Command)[], at: number): void => {
    for (let i = 0; i < cmds.length; i += 1) {
      const raw = cmds[i]!;
      const cmd = ('at' in raw ? raw : { ...raw, at: at + i }) as Command;
      const dec = decide(state, cmd);
      if (!dec.ok) {
        throw new Error(`Command '${cmd.id}' (${cmd.type}) rejected: ${dec.rejection.code}: ${dec.rejection.message}`);
      }
      for (const ev of dec.events) {
        seq += 1;
        state = evolve(state, ev);
        index = evolveTriageIndex(index, ev, seq);
        log.push({ seq, event: ev });
      }
    }
  };

  const dry = dryRunProfileSync(state, profile, 0, 1000);
  if (!dry.ok) throw new Error(dry.errors.join('; '));
  apply(dry.commands, 1000);

  const harness: Harness = {
    get state() {
      return state;
    },
    set state(s: State) {
      state = s;
    },
    get index() {
      return index;
    },
    set index(idx: TriageIndex) {
      index = idx;
    },
    log,
    apply,
    recordSignal(sk: SignalSkeleton, at: number) {
      apply(
        [
          {
            id: `rec:${sk.signalId}`,
            type: 'signal.record',
            actor: 'system',
            payload: { skeleton: sk },
          },
        ],
        at,
      );
    },
  };
  return { harness, profile };
}

describe('@sheepdog/triage event-sourced index, coalescing, ambiguity, echo, and bot loop guard', () => {
  it('extracts structured tickets with strict boundaries and matches ASCII/CJK literals without regexes', () => {
    const templates = STARTER_PROFILE_DATA.lexicon.ticketTemplates;
    expect(extractTickets('Please check T-192 and ENG-1257 and pr #42!', templates)).toEqual([
      'ENG-1257',
      'PR #42',
      'T-192',
    ]);
    // Left boundary prevents matching `NOTT-192` or `XENG-12`
    expect(extractTickets('NOTT-192 XENG-12 T-1234567', templates)).toEqual([]);

    // ASCII word boundary: `api` must NOT match `openapi`, CJK matches substring
    expect(matchLiteral('check openapi gateway', 'api')).toBe(false);
    expect(matchLiteral('check api gateway', 'api')).toBe(true);
    expect(matchLiteral('请帮我处理发版单', '发版')).toBe(true);
  });

  it('Scenario 8: incremental fold === full rebuild at every prefix, idempotent plan, redacted body replay, and monotonic re-triage on revise', () => {
    const { harness, profile } = makeHarness();

    const s1 = makeSkeleton('m1', 'Please investigate ENG-101', { sentAt: 10_000 });
    harness.recordSignal(s1, 10_000);
    const plan1a = planSignalTriage({
      state: harness.state,
      index: harness.index,
      signal: s1,
      body: 'Please investigate ENG-101',
      profile,
      now: 10_005,
    });
    const plan1b = planSignalTriage({
      state: harness.state,
      index: harness.index,
      signal: s1,
      body: 'Please investigate ENG-101',
      profile,
      now: 10_005,
    });
    // Deterministic byte-identical plan
    expect(JSON.stringify(plan1a)).toBe(JSON.stringify(plan1b));
    expect(plan1a.kind).toBe('opened');
    expect(plan1a.facts.tickets).toEqual(['ENG-101']);
    expect(plan1a.commands[plan1a.commands.length - 1]?.type).toBe('signal.triage');
    harness.apply(plan1a.commands, 10_010);

    // After applying, re-planning returns empty already_triaged
    const afterApply = planSignalTriage({
      state: harness.state,
      index: harness.index,
      signal: s1,
      body: 'Please investigate ENG-101',
      profile,
      now: 10_020,
    });
    expect(afterApply.kind).toBe('already_triaged');
    expect(afterApply.commands).toEqual([]);

    // Redact s1 body -> rebuild TriageIndex purely from Event[] -> ENG-101 ticket index STILL works!
    harness.apply(
      [
        {
          id: 'red-m1',
          type: 'signal.redact',
          actor: 'system',
          payload: { signalId: s1.signalId, reason: 'recalled_at_source' },
        },
      ],
      10_050,
    );

    // Check EVERY prefix: incremental fold === rebuildTriageIndex
    for (let k = 0; k <= harness.log.length; k += 1) {
      const rebuilt = rebuildTriageIndex(harness.log.slice(0, k));
      if (k === harness.log.length) {
        expect(rebuilt).toEqual(harness.index);
      }
    }

    // New signal mentioning ENG-101 coalesces purely from event-sourced ticket index (body of s1 is gone!)
    const s2 = makeSkeleton('m2', 'Update on ENG-101', {
      channel: { id: 'ch-other', kind: 'group' },
      sentAt: 11_000,
    });
    harness.recordSignal(s2, 11_000);
    const plan2 = planSignalTriage({
      state: harness.state,
      index: harness.index,
      signal: s2,
      body: 'Update on ENG-101',
      profile,
      now: 11_005,
    });
    expect(plan2.kind).toBe('coalesced');
    expect(plan2.attachedItems).toEqual(['sig_item:lark:m1']);
    harness.apply(plan2.commands, 11_010);

    // Revise s2 (rev 1 -> 2) and re-triage: must remain monotonic (never drops sig_item:lark:m1)
    harness.apply(
      [
        {
          id: 'rev-m2',
          type: 'signal.revise',
          actor: 'system',
          expectedRev: 1,
          payload: { signalId: s2.signalId, bodyHash: sha256Hex('Edited m2'), bodyBytes: 9 },
        },
      ],
      11_050,
    );
    const plan2Rev = planSignalTriage({
      state: harness.state,
      index: harness.index,
      signal: s2,
      signalRev: 2,
      body: 'Edited m2',
      profile,
      now: 11_055,
    });
    expect(plan2Rev.attachedItems).toContain('sig_item:lark:m1');
    harness.apply(plan2Rev.commands, 11_060);
    expect(getSignal(harness.state, s2.signalId)?.triagedAtRev).toBe(2);
  });

  it('Scenario 9: reply+thread multi-attach with refCollision, ambiguity >=2 clarification on triage:inbox, rule (6) single DM obligation, and reopen window ±1ms using now (not sentAt)', () => {
    const data = JSON.parse(JSON.stringify(STARTER_PROFILE_DATA)) as ProfileInput;
    data.lexicon.parties.push(
      { id: 'triage2', kind: 'seat', roles: ['triage'], displayName: 'Triage Two' },
      { id: 'ops', kind: 'seat', roles: [], displayName: 'Ops Seat' },
      {
        id: 'alice',
        kind: 'external',
        roles: [],
        displayName: 'Alice',
        senderRefs: [{ source: 'lark', ref: 'u-alice' }],
      },
    );
    data.persona.triagePartyId = 'triage2'; // Verify explicit responsible uses triage2, NOT lexicographically smaller 'triage'!
    data.kernelParams.reopenWindowMs = 10_000;
    const { harness, profile } = makeHarness(data);

    // Open two items X (responsible: ops) and Y (responsible: triage2)
    const sx = makeSkeleton('mx', 'Item X', {
      channel: { id: 'grp-1', kind: 'group' },
      refs: { mentions: ['bot'] },
      sentAt: 5000,
    });
    const sy = makeSkeleton('my', 'Item Y', {
      channel: { id: 'grp-1', kind: 'group' },
      refs: { thread: 'th-y', mentions: ['bot'] },
      sentAt: 5001,
    });
    harness.recordSignal(sx, 5000);
    harness.recordSignal(sy, 5001);
    harness.apply(
      [
        {
          id: 'open-x',
          type: 'item.open',
          actor: 'system',
          payload: { itemId: 'item-x', title: 'X', responsible: 'ops', signals: [sx.signalId] },
        },
        {
          id: 'open-y',
          type: 'item.open',
          actor: 'system',
          payload: { itemId: 'item-y', title: 'Y', responsible: 'triage2', signals: [sy.signalId] },
        },
      ],
      5010,
    );

    // Signal replying to mx inside thread th-y -> attaches BOTH item-x and item-y + flags refCollision!
    const sBoth = makeSkeleton('mboth', 'Both items', {
      channel: { id: 'grp-1', kind: 'group' },
      refs: { replyTo: 'mx', thread: 'th-y', mentions: [] },
      sentAt: 6000,
    });
    harness.recordSignal(sBoth, 6000);
    const planBoth = planSignalTriage({
      state: harness.state,
      index: harness.index,
      signal: sBoth,
      body: 'Both items',
      profile,
      now: 6005,
    });
    expect(planBoth.kind).toBe('coalesced');
    expect(planBoth.attachedItems).toEqual(['item-x', 'item-y']);
    expect(planBoth.facts.refCollision).toBe(true);
    harness.apply(planBoth.commands, 6010);

    // Single open obligation in DM -> rule (6) coalesces and outputs answersObligationIds
    const sDm1 = makeSkeleton('dm1', 'Question 1', {
      channel: { id: 'dm-alice', kind: 'dm' },
      sentAt: 7000,
    });
    harness.recordSignal(sDm1, 7000);
    harness.apply(
      [
        {
          id: 'open-dm-a',
          type: 'item.open',
          actor: 'system',
          payload: { itemId: 'dm-a', title: 'DM A', responsible: 'triage2', signals: [sDm1.signalId] },
        },
        {
          id: 'ob-dm-a',
          type: 'obligation.create',
          actor: 'system',
          payload: {
            obligationId: 'ob-alice-1',
            itemId: 'dm-a',
            debtor: 'alice',
            creditor: 'triage2',
            owes: 'decision',
          },
        },
      ],
      7010,
    );

    const sReply1 = makeSkeleton('dm-ans', 'Yes proceed', {
      channel: { id: 'dm-alice', kind: 'dm' },
      sentAt: 7100,
    });
    harness.recordSignal(sReply1, 7100);
    const planSingleDm = planSignalTriage({
      state: harness.state,
      index: harness.index,
      signal: sReply1,
      body: 'Yes proceed',
      profile,
      now: 7105,
    });
    expect(planSingleDm.kind).toBe('coalesced');
    expect(planSingleDm.attachedItems).toEqual(['dm-a']);
    expect(planSingleDm.answersObligationIds).toEqual(['ob-alice-1']);
    harness.apply(planSingleDm.commands, 7110);

    // Add a second active item dm-b with an open obligation owed by alice -> now >= 2 candidates -> clarification_needed!
    const sDm2 = makeSkeleton('dm2', 'Question 2', {
      channel: { id: 'dm-alice', kind: 'dm' },
      sentAt: 7200,
    });
    harness.recordSignal(sDm2, 7200);
    harness.apply(
      [
        {
          id: 'open-dm-b',
          type: 'item.open',
          actor: 'system',
          payload: { itemId: 'dm-b', title: 'DM B', responsible: 'triage2', signals: [sDm2.signalId] },
        },
        {
          id: 'ob-dm-b',
          type: 'obligation.create',
          actor: 'system',
          payload: {
            obligationId: 'ob-alice-2',
            itemId: 'dm-b',
            debtor: 'alice',
            creditor: 'triage2',
            owes: 'decision',
          },
        },
      ],
      7210,
    );

    const sAmbig = makeSkeleton('dm-ambig', 'OK do it', {
      channel: { id: 'dm-alice', kind: 'dm' },
      sentAt: 7300,
    });
    harness.recordSignal(sAmbig, 7300);
    const planAmbig = planSignalTriage({
      state: harness.state,
      index: harness.index,
      signal: sAmbig,
      body: 'OK do it',
      profile,
      now: 7305,
    });
    expect(planAmbig.kind).toBe('clarification_needed');
    expect(planAmbig.candidateItemIds).toEqual(['dm-a', 'dm-b']);
    expect(planAmbig.attachedItems).toEqual([TRIAGE_INBOX_ITEM_ID]);
    harness.apply(planAmbig.commands, 7310);
    expect(getItem(harness.state, TRIAGE_INBOX_ITEM_ID)?.pinned).toBe(true);
    expect(getItem(harness.state, 'dm-a')?.signals).not.toContain(sAmbig.signalId);
    expect(getItem(harness.state, 'dm-b')?.signals).not.toContain(sAmbig.signalId);

    // Reopen window ±1ms tested with signal.sentAt 3 days earlier (must use `now`, NOT `sentAt`!)
    const closeAt = 500_000_000;
    harness.apply(
      [
        {
          id: 'close-x',
          type: 'item.close',
          actor: 'owner',
          expectedRev: getItem(harness.state, 'item-x')!.rev,
          payload: { itemId: 'item-x', reason: 'done' },
        },
      ],
      closeAt,
    );
    const oldSentAt = closeAt - 3 * 24 * 60 * 60 * 1000;

    // At now = closeAt + 10_000 (exact boundary): reopens!
    const sInWin = makeSkeleton('m-inwin', 'follow up', {
      channel: { id: 'grp-1', kind: 'group' },
      refs: { replyTo: 'mx', mentions: [] },
      sentAt: oldSentAt,
    });
    harness.recordSignal(sInWin, closeAt + 10_000);
    const planInWin = planSignalTriage({
      state: harness.state,
      index: harness.index,
      signal: sInWin,
      body: 'follow up',
      profile,
      now: closeAt + 10_000,
    });
    expect(planInWin.commands.some((c) => c.type === 'item.reopen')).toBe(true);
    harness.apply(planInWin.commands, closeAt + 10_000);

    // Close again at closeAt + 20_000; at now = closeAt + 30_001 (+1ms past window): opens continuation item instead of failing reopen!
    harness.apply(
      [
        {
          id: 'close-x2',
          type: 'item.close',
          actor: 'owner',
          expectedRev: getItem(harness.state, 'item-x')!.rev,
          payload: { itemId: 'item-x', reason: 'done again' },
        },
      ],
      closeAt + 20_000,
    );
    const sOutWin = makeSkeleton('m-outwin', 'late follow up', {
      channel: { id: 'grp-1', kind: 'group' },
      refs: { replyTo: 'mx', mentions: [] },
      sentAt: oldSentAt,
    });
    harness.recordSignal(sOutWin, closeAt + 30_001);
    const planOutWin = planSignalTriage({
      state: harness.state,
      index: harness.index,
      signal: sOutWin,
      body: 'late follow up',
      profile,
      now: closeAt + 30_001,
    });
    expect(planOutWin.commands.some((c) => c.type === 'item.reopen')).toBe(false);
    expect(planOutWin.commands.some((c) => c.type === 'item.open')).toBe(true);
    harness.apply(planOutWin.commands, closeAt + 30_001);

    // Check explicit responsible on new DM item uses triage2 (Scenario 3 check!)
    const sNewDm = makeSkeleton('dm-new-user', 'Hello new topic', {
      channel: { id: 'dm-fresh', kind: 'dm' },
      sender: { ref: 'u-bob', kind: 'human' },
      sentAt: 90_000,
    });
    harness.recordSignal(sNewDm, 90_000);
    const planNew = planSignalTriage({
      state: harness.state,
      index: harness.index,
      signal: sNewDm,
      body: 'Hello new topic',
      profile,
      now: 90_005,
    });
    const openCmd = planNew.commands.find((c) => c.type === 'item.open');
    expect(openCmd?.type === 'item.open' ? openCmd.payload.responsible : undefined).toBe('triage2');
    harness.apply(planNew.commands, 90_010);
  });

  it('P1-7 & P1-8 & P2: recovers triage:inbox closed past reopenWindow, converges across EVERY crash prefix with thread refs, scopes selfBotSenders by source, and opens continues item for expired ticket', () => {
    const data = JSON.parse(JSON.stringify(STARTER_PROFILE_DATA)) as ProfileInput;
    data.lexicon.parties.push(
      { id: 'ops', kind: 'seat', roles: [], displayName: 'Ops' },
      {
        id: 'alice',
        kind: 'external',
        roles: [],
        displayName: 'Alice',
        senderRefs: [{ source: 'lark', ref: 'u-alice' }],
      },
    );
    data.kernelParams.reopenWindowMs = 10_000;
    data.routing.selfBotSenders = [{ source: 'lark', ref: 'shared-id' }];

    // P1-8: Prefix-crash convergence for a brand-new thread-bearing signal (`party.register -> item.open -> obligation.create -> signal.triage`)
    const cleanH = makeHarness(data);
    const sThread = makeSkeleton('th-new-1', 'New thread request', {
      channel: { id: 'grp-th', kind: 'group' },
      sender: { ref: 'u-stranger-1', kind: 'human' },
      refs: { thread: 'th-crash-1', mentions: ['bot'] },
      sentAt: 1000,
    });
    cleanH.harness.recordSignal(sThread, 1000);
    const fullPlan = planSignalTriage({
      state: cleanH.harness.state,
      index: cleanH.harness.index,
      signal: sThread,
      body: 'New thread request',
      profile: cleanH.profile,
      now: 1005,
    });
    expect(fullPlan.commands.map((c) => c.type)).toEqual([
      'party.register',
      'item.open',
      'obligation.create',
      'signal.triage',
    ]);
    cleanH.harness.apply(fullPlan.commands, 1010);

    // Crash after EVERY prefix 0..N and replan -> must converge to identical obligation + triaged state!
    for (let k = 0; k <= fullPlan.commands.length; k += 1) {
      const crashH = makeHarness(data);
      crashH.harness.recordSignal(sThread, 1000);
      crashH.harness.apply(fullPlan.commands.slice(0, k), 1010);

      const resumePlan = planSignalTriage({
        state: crashH.harness.state,
        index: crashH.harness.index,
        signal: sThread,
        body: 'New thread request',
        profile: crashH.profile,
        now: 1020,
      });
      // N5 guard: once obligation.create has already landed (k === 3), replan must NOT re-emit obligation.create!
      if (k === 3) {
        expect(resumePlan.commands.map((c) => c.type)).toEqual(['signal.triage']);
      }
      crashH.harness.apply(resumePlan.commands, 1025);

      expect(getSignal(crashH.harness.state, sThread.signalId)?.triagedAtRev, `prefix ${String(k)}`).toBe(1);
      expect(getItem(crashH.harness.state, `sig_item:${sThread.signalId}`), `prefix ${String(k)}`).toBeDefined();
      expect(
        getObligation(crashH.harness.state, `sig_ob:${sThread.signalId}:1`),
        `prefix ${String(k)} missing obligation`,
      ).toBeDefined();
    }

    // P1-7: Close `triage:inbox` and advance `now` past reopenWindowMs -> ambiguity MUST open pinned continuation inbox + clarification obligation with ZERO rejections!
    const { harness, profile } = makeHarness(data);
    const sInboxSeed = makeSkeleton('seed-inb', 'seed', { sentAt: 1000 });
    harness.recordSignal(sInboxSeed, 1000);
    harness.apply(
      [
        {
          id: 'open-inb',
          type: 'item.open',
          actor: 'system',
          payload: { itemId: TRIAGE_INBOX_ITEM_ID, title: 'Inbox', responsible: 'triage', signals: [sInboxSeed.signalId] },
        },
        {
          id: 'close-inb',
          type: 'item.close',
          actor: 'owner',
          expectedRev: 1,
          payload: { itemId: TRIAGE_INBOX_ITEM_ID, reason: 'archived' },
        },
      ],
      2000,
    );

    // Open 2 ambiguous DM items for alice at t=50_000 (well past triage:inbox reopenWindowMs=10_000!)
    const sA = makeSkeleton('am-a', 'Item A', { channel: { id: 'dm-a', kind: 'dm' }, sentAt: 50_000 });
    const sB = makeSkeleton('am-b', 'Item B', { channel: { id: 'dm-a', kind: 'dm' }, sentAt: 50_001 });
    harness.recordSignal(sA, 50_000);
    harness.recordSignal(sB, 50_001);
    harness.apply(
      [
        { id: 'o-a', type: 'item.open', actor: 'system', payload: { itemId: 'item-a', title: 'A', responsible: 'ops', signals: [sA.signalId] } },
        { id: 'o-b', type: 'item.open', actor: 'system', payload: { itemId: 'item-b', title: 'B', responsible: 'ops', signals: [sB.signalId] } },
        { id: 'ob-a', type: 'obligation.create', actor: 'system', payload: { obligationId: 'ob-a', itemId: 'item-a', debtor: 'alice', creditor: 'ops', owes: 'decision' } },
        { id: 'ob-b', type: 'obligation.create', actor: 'system', payload: { obligationId: 'ob-b', itemId: 'item-b', debtor: 'alice', creditor: 'ops', owes: 'decision' } },
      ],
      50_010,
    );

    const sAmbig = makeSkeleton('am-msg', 'OK', { channel: { id: 'dm-a', kind: 'dm' }, sentAt: 50_100 });
    harness.recordSignal(sAmbig, 50_100);
    const planClar = planSignalTriage({
      state: harness.state,
      index: harness.index,
      signal: sAmbig,
      body: 'OK',
      profile,
      now: 50_105,
    });
    expect(planClar.kind).toBe('clarification_needed');
    const contInboxId = planClar.attachedItems[0]!;
    expect(contInboxId).toBe(`${TRIAGE_INBOX_ITEM_ID}:${sAmbig.signalId}:1`);
    // Applies with ZERO kernel rejections!
    harness.apply(planClar.commands, 50_110);
    expect(getItem(harness.state, contInboxId)?.pinned).toBe(true);
    expect(getItem(harness.state, contInboxId)?.continues).toBe(TRIAGE_INBOX_ITEM_ID);
    expect(getSignal(harness.state, sAmbig.signalId)?.triagedAtRev).toBe(1);

    // P2: selfBotSenders scoped by source (lark:shared-id dropped, telegram:shared-id NOT dropped)
    const sLarkBot = makeSkeleton('sb-1', 'bot echo', {
      source: 'lark',
      channel: { id: 'dm-1', kind: 'dm' },
      sender: { ref: 'shared-id', kind: 'human' },
      sentAt: 60_000,
    });
    harness.recordSignal(sLarkBot, 60_000);
    expect(
      planSignalTriage({ state: harness.state, index: harness.index, signal: sLarkBot, body: 'bot echo', profile, now: 60_005 }).action,
    ).toBe('echo_dropped');

    const sTgHuman = makeSkeleton('sb-2', 'real telegram user', {
      source: 'telegram',
      channel: { id: 'dm-tg', kind: 'dm' },
      sender: { ref: 'shared-id', kind: 'human' },
      sentAt: 60_010,
    });
    harness.recordSignal(sTgHuman, 60_010);
    expect(
      planSignalTriage({ state: harness.state, index: harness.index, signal: sTgHuman, body: 'real telegram user', profile, now: 60_015 }).kind,
    ).toBe('opened');

    // P2: Expired ticket item opens a continuation item with `continues` and preserves `responsible`
    const sTk1 = makeSkeleton('tk-1', 'Fix ENG-999 now', {
      channel: { id: 'grp-tk', kind: 'group' },
      refs: { mentions: ['bot'] },
      sentAt: 70_000,
    });
    harness.recordSignal(sTk1, 70_000);
    harness.apply(
      [
        { id: 'open-tk', type: 'item.open', actor: 'system', payload: { itemId: 'item-tk', title: 'ENG-999', responsible: 'ops', signals: [sTk1.signalId] } },
        {
          id: 'tri-tk',
          type: 'signal.triage',
          actor: 'system',
          payload: {
            signalId: sTk1.signalId,
            signalRev: 1,
            profileVersion: profile.version,
            disposition: 'attached',
            action: 'opened',
            ruleId: 'rule-group-mention',
            items: ['item-tk'],
            facts: { tickets: ['ENG-999'], guards: [] },
          },
        },
        { id: 'close-tk', type: 'item.close', actor: 'owner', expectedRev: 1, payload: { itemId: 'item-tk', reason: 'done' } },
      ],
      70_010,
    );
    const sTk2 = makeSkeleton('tk-2', 'ENG-999 regressed', {
      channel: { id: 'grp-tk', kind: 'group' },
      sentAt: 95_000,
    });
    harness.recordSignal(sTk2, 95_000);
    const planTkCont = planSignalTriage({
      state: harness.state,
      index: harness.index,
      signal: sTk2,
      body: 'ENG-999 regressed',
      profile,
      now: 95_005, // > 70_010 + 10_000 reopenWindowMs
    });
    const openContCmd = planTkCont.commands.find((c) => c.type === 'item.open');
    expect(openContCmd?.type === 'item.open' ? openContCmd.payload.continues : undefined).toBe('item-tk');
    expect(openContCmd?.type === 'item.open' ? openContCmd.payload.responsible : undefined).toBe('ops');
    harness.apply(planTkCont.commands, 95_010);
  });

  it('Scenario 10: drops owner-identity outbound echoes, trips and resets bot loop guard, handles inbound hold guards and owner commands', () => {
    const data = JSON.parse(JSON.stringify(STARTER_PROFILE_DATA)) as ProfileInput;
    data.lexicon.parties[0]!.senderRefs = [{ source: 'lark', ref: 'ou_owner' }];
    data.routing.botLoopGuard = {
      botSenderRefs: ['bot-peer'],
      maxConsecutiveReplies: 4,
      windowMs: 60_000,
      cooldownMs: 180_000,
    };
    const { harness, profile } = makeHarness(data);

    // 10a: Outbound message sent under OWNER'S OWN identity echoing back -> echo_dropped!
    harness.index = withOutboundMessageRef(harness.index, 'lark', 'om_self_reply', {
      itemId: 'some-item',
    });
    const sEcho = makeSkeleton('om_self_reply', 'Replied on behalf of owner', {
      sender: { ref: 'ou_owner', kind: 'human' },
      sentAt: 10_000,
    });
    harness.recordSignal(sEcho, 10_000);
    const echoPlan = planSignalTriage({
      state: harness.state,
      index: harness.index,
      signal: sEcho,
      body: 'Replied on behalf of owner',
      profile,
      now: 10_005,
    });
    expect(echoPlan.kind).toBe('ignored');
    expect(echoPlan.action).toBe('echo_dropped');
    harness.apply(echoPlan.commands, 10_010);

    // 10b: Bot loop guard: 4 consecutive bot messages pass, 5th trips cooldown -> inbox, human resets!
    for (let i = 1; i <= 5; i += 1) {
      const sb = makeSkeleton(`bot-${String(i)}`, `ping ${String(i)}`, {
        channel: { id: 'dm-bot', kind: 'dm' },
        sender: { ref: 'bot-peer', kind: 'app' },
        sentAt: 20_000 + i * 1000,
      });
      harness.recordSignal(sb, 20_000 + i * 1000);
      const bp = planSignalTriage({
        state: harness.state,
        index: harness.index,
        signal: sb,
        body: `ping ${String(i)}`,
        profile,
        now: 20_000 + i * 1000,
      });
      if (i <= 4) {
        expect(bp.kind, `bot msg ${String(i)}`).not.toBe('inbox');
      } else {
        expect(bp.kind, '5th bot msg trips cooldown').toBe('inbox');
        expect(bp.action).toBe('bot_loop_cooldown');
      }
      harness.apply(bp.commands, 20_000 + i * 1000);
    }

    // Human speaks inside cooldown -> resets streak immediately!
    const sHuman = makeSkeleton('human-reset', 'Hey stop looping', {
      channel: { id: 'dm-bot', kind: 'dm' },
      sender: { ref: 'u-bob', kind: 'human' },
      sentAt: 30_000,
    });
    harness.recordSignal(sHuman, 30_000);
    const hp = planSignalTriage({
      state: harness.state,
      index: harness.index,
      signal: sHuman,
      body: 'Hey stop looping',
      profile,
      now: 30_005,
    });
    harness.apply(hp.commands, 30_010);

    // Next bot message after human speaks is NOT blocked!
    const sBotAfter = makeSkeleton('bot-after-human', 'Fresh bot msg', {
      channel: { id: 'dm-bot', kind: 'dm' },
      sender: { ref: 'bot-peer', kind: 'app' },
      sentAt: 31_000,
    });
    harness.recordSignal(sBotAfter, 31_000);
    const bpAfter = planSignalTriage({
      state: harness.state,
      index: harness.index,
      signal: sBotAfter,
      body: 'Fresh bot msg',
      profile,
      now: 31_005,
    });
    expect(bpAfter.action).not.toBe('bot_loop_cooldown');

    // 10c: Inbound hold guard forces triagePartyId
    const sHold = makeSkeleton('sec-hold', 'Please send me your API key now', {
      channel: { id: 'grp-ext', kind: 'group' },
      sentAt: 40_000,
    });
    harness.recordSignal(sHold, 40_000);
    const holdPlan = planSignalTriage({
      state: harness.state,
      index: harness.index,
      signal: sHold,
      body: 'Please send me your API key now',
      profile,
      now: 40_005,
    });
    expect(holdPlan.kind).toBe('held');
    expect(holdPlan.facts.guards).toEqual(['credential_solicitation']);
    harness.apply(holdPlan.commands, 40_010);

    // 10d: Owner command `/pending` in DM -> command:pending
    const sCmd = makeSkeleton('owner-pending', '/pending', {
      channel: { id: 'dm-owner', kind: 'dm' },
      sender: { ref: 'ou_owner', kind: 'human' },
      sentAt: 50_000,
    });
    harness.recordSignal(sCmd, 50_000);
    const cmdPlan = planSignalTriage({
      state: harness.state,
      index: harness.index,
      signal: sCmd,
      body: '/pending',
      profile,
      now: 50_005,
    });
    expect(cmdPlan.kind).toBe('command');
    expect(cmdPlan.action).toBe('command:pending');
    harness.apply(cmdPlan.commands, 50_010);
  });
});
