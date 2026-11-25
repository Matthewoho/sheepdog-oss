import {
  getItem,
  getObligation,
  getParty,
  getSignal,
  listObligations,
  type ItemId,
  type ObligationId,
  type PartyId,
  type SignalSkeleton,
  type State,
  type TriageDisposition,
  type TriageFacts,
} from '@sheepdog/kernel';
import {
  sha256Hex,
  type CompiledProfile,
  type TriageRule,
  type UnsentCommand,
} from '@sheepdog/profile';
import {
  channelKey,
  senderChannelKey,
  sourceMsgKey,
  threadKey,
  type ChannelTailEntry,
  type OutboundMsgRef,
  type TriageIndex,
} from './index-fold.js';
import { extractTickets, matchLiteral } from './matcher.js';

export const TRIAGE_INBOX_ITEM_ID = 'triage:inbox';

export interface PlanSignalTriageInput {
  readonly state: State;
  readonly index: TriageIndex;
  readonly signal: SignalSkeleton;
  readonly signalRev?: number;
  readonly signalRedacted?: boolean;
  readonly body: string | null;
  readonly profile: CompiledProfile;
  readonly now: number;
  readonly clickedItemId?: ItemId;
  readonly extraOutboundMsgs?: ReadonlyMap<string, OutboundMsgRef>;
}

export interface TriagePlan {
  readonly kind:
    | 'already_triaged'
    | 'ignored'
    | 'inbox'
    | 'coalesced'
    | 'opened'
    | 'clarification_needed'
    | 'delivered'
    | 'command'
    | 'auto_reply'
    | 'held';
  readonly disposition: TriageDisposition;
  readonly action: string;
  readonly ruleId: string;
  readonly commands: readonly UnsentCommand[];
  readonly attachedItems: readonly ItemId[];
  readonly candidateItemIds: readonly ItemId[];
  readonly answersObligationIds: readonly ObligationId[];
  readonly deliverToPartyId?: PartyId;
  readonly autoReplyTemplate?: string;
  readonly facts: TriageFacts;
}

function compareStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function uniqueSorted(items: readonly string[]): string[] {
  return Array.from(new Set(items)).sort(compareStr);
}

function isBotEntry(
  entry: { readonly senderRef: string; readonly senderKind: SignalSkeleton['sender']['kind'] },
  profile: CompiledProfile,
): boolean {
  return entry.senderKind === 'app' || profile.botSenderRefs.has(entry.senderRef);
}

/**
 * Purely evaluates bot-loop guard from the bounded per-channel sender tail using `sentAt` timestamps.
 * Human messages reset the consecutive bot streak immediately.
 */
function isBotLoopTripped(
  tail: readonly ChannelTailEntry[],
  signal: SignalSkeleton,
  profile: CompiledProfile,
): boolean {
  if (!isBotEntry({ senderRef: signal.sender.ref, senderKind: signal.sender.kind }, profile)) {
    return false;
  }
  const cfg = profile.data.routing.botLoopGuard;

  // Replay tail entries up to signal.sentAt (excluding duplicate of this exact event if already in tail)
  let botRunTimestamps: number[] = [];
  let trippedUntil = -1;
  let skippedSelf = false;

  for (const entry of tail) {
    if (entry.sentAt > signal.sentAt) {
      continue;
    }
    if (
      !skippedSelf &&
      entry.sentAt === signal.sentAt &&
      entry.senderRef === signal.sender.ref &&
      entry.senderKind === signal.sender.kind
    ) {
      skippedSelf = true;
      continue;
    }
    if (isBotEntry(entry, profile)) {
      const cutoff = entry.sentAt - cfg.windowMs;
      botRunTimestamps = botRunTimestamps.filter((ts) => ts >= cutoff);
      botRunTimestamps.push(entry.sentAt);
      if (botRunTimestamps.length >= cfg.maxConsecutiveReplies) {
        trippedUntil = Math.max(trippedUntil, entry.sentAt + cfg.cooldownMs);
      }
    } else {
      // Human spoke: immediately clear streak and cooldown
      botRunTimestamps = [];
      trippedUntil = -1;
    }
  }

  if (trippedUntil >= 0 && signal.sentAt < trippedUntil) {
    return true;
  }

  // Include the incoming bot signal itself
  const cutoff = signal.sentAt - cfg.windowMs;
  const activeRun = botRunTimestamps.filter((ts) => ts >= cutoff);
  return activeRun.length + 1 > cfg.maxConsecutiveReplies;
}

function isItemWithinReopenWindow(
  state: State,
  itemId: ItemId,
  now: number,
  profile: CompiledProfile,
): boolean {
  const item = getItem(state, itemId);
  if (item === undefined) return false;
  if (item.status === 'open') return true;
  if (item.closure === undefined) return false;
  const windowMs = state.policy?.params.reopenWindowMs ?? profile.data.kernelParams.reopenWindowMs;
  return now >= item.closure.at && now - item.closure.at <= windowMs;
}

function resolveSenderParty(
  signal: SignalSkeleton,
  profile: CompiledProfile,
): {
  readonly partyId: PartyId | undefined;
  readonly isDeclared: boolean;
  readonly isVip: boolean;
} {
  if (signal.sender.ref.length === 0) {
    return { partyId: undefined, isDeclared: false, isVip: false };
  }
  const declared = profile.partyBySenderKey.get(`${signal.source}\0${signal.sender.ref}`);
  if (declared !== undefined) {
    return {
      partyId: declared.id,
      isDeclared: true,
      isVip: declared.vip !== undefined,
    };
  }
  const derivedId = `ext:${signal.source}:${sha256Hex(signal.sender.ref).slice(0, 12)}`;
  return { partyId: derivedId, isDeclared: false, isVip: false };
}

function ensureExternalPartyRegistered(
  state: State,
  partyId: PartyId | undefined,
  isDeclared: boolean,
  signal: SignalSkeleton,
  rev: number,
  commands: UnsentCommand[],
): void {
  if (partyId === undefined || isDeclared) {
    return;
  }
  if (getParty(state, partyId) !== undefined) {
    return;
  }
  commands.push({
    id: `tri_reg:${signal.signalId}:${String(rev)}:${partyId}`,
    type: 'party.register',
    actor: 'system',
    payload: {
      partyId,
      kind: 'external',
      roles: [],
    },
  });
}

function matchTriageRule(
  rule: TriageRule,
  signal: SignalSkeleton,
  senderPartyId: PartyId | undefined,
  isVip: boolean,
  body: string | null,
): boolean {
  if (rule.channelKinds !== undefined && !rule.channelKinds.includes(signal.channel.kind)) {
    return false;
  }
  if (rule.channelIds !== undefined && !rule.channelIds.includes(signal.channel.id)) {
    return false;
  }
  if (rule.senderKinds !== undefined && !rule.senderKinds.includes(signal.sender.kind)) {
    return false;
  }
  if (
    rule.senderPartyIds !== undefined &&
    (senderPartyId === undefined || !rule.senderPartyIds.includes(senderPartyId))
  ) {
    return false;
  }
  if (rule.vipOnly === true && !isVip) {
    return false;
  }
  if (rule.requiresMention === true) {
    if (signal.refs.mentions.length === 0) {
      return false;
    }
    if (
      rule.mentionRefs !== undefined &&
      !rule.mentionRefs.some((mr) => signal.refs.mentions.includes(mr))
    ) {
      return false;
    }
  }
  if (rule.keywords !== undefined && rule.keywords.length > 0) {
    if (body === null || !rule.keywords.some((kw) => matchLiteral(body, kw))) {
      return false;
    }
  }
  return true;
}

function makeTriageCommand(
  signal: SignalSkeleton,
  signalRev: number,
  profile: CompiledProfile,
  disposition: TriageDisposition,
  action: string,
  ruleId: string,
  items: readonly ItemId[],
  answersObligationIds: readonly ObligationId[],
  facts: TriageFacts,
): UnsentCommand {
  return {
    id: `tri:${signal.signalId}:${String(signalRev)}`,
    type: 'signal.triage',
    actor: 'system',
    payload: {
      signalId: signal.signalId,
      signalRev,
      profileVersion: profile.version,
      disposition,
      action,
      ruleId,
      items: [...items],
      ...(answersObligationIds.length > 0
        ? { answersObligationIds: [...answersObligationIds] }
        : {}),
      facts: {
        tickets: [...facts.tickets],
        guards: [...facts.guards],
        ...(facts.refCollision !== undefined ? { refCollision: facts.refCollision } : {}),
      },
    },
  };
}

function buildItemTitle(signal: SignalSkeleton, body: string | null): string {
  if (body !== null) {
    const trimmed = body.replace(/\s+/g, ' ').trim();
    if (trimmed.length > 0) {
      return trimmed.length > 80 ? `${trimmed.slice(0, 77)}...` : trimmed;
    }
  }
  return `Signal ${signal.signalId}`;
}

/**
 * Pure, deterministic signal triage and coalescing planner.
 * Never mutates inputs; every non-empty plan ends with `signal.triage` (`tri:<signalId>:<rev>`).
 */
export function planSignalTriage(input: PlanSignalTriageInput): TriagePlan {
  const { state, index, signal, profile, now } = input;
  const sigState = getSignal(state, signal.signalId);
  const signalRev = input.signalRev ?? sigState?.rev ?? 1;
  const isRedacted = input.signalRedacted === true || sigState?.redacted === true;
  const effectiveBody = isRedacted ? null : input.body;

  const ownerPartyId = profile.data.persona.ownerPartyId;
  const triagePartyId = profile.data.persona.triagePartyId;
  const emptyFacts: TriageFacts = { tickets: [], guards: [] };

  // Step 0: Idempotency keyed on (signalId, signalRev)
  if (index.triagedRevs.get(signal.signalId) === signalRev) {
    return {
      kind: 'already_triaged',
      disposition: 'ignored',
      action: 'already_triaged',
      ruleId: 'builtin:already_triaged',
      commands: [],
      attachedItems: index.triagedItemsBySignal.get(signal.signalId) ?? [],
      candidateItemIds: [],
      answersObligationIds: [],
      facts: emptyFacts,
    };
  }

  // Prior attached items for monotonic re-triage (rev 1 -> rev 2 never drops previously attached items)
  const priorAttachedItems = (index.triagedItemsBySignal.get(signal.signalId) ?? []).filter(
    (id) => getItem(state, id)?.signals.includes(signal.signalId) === true,
  );

  // Redacted signal: never extract body tickets (I12), preserve any prior attachments
  if (isRedacted) {
    if (priorAttachedItems.length > 0) {
      const cmd = makeTriageCommand(
        signal,
        signalRev,
        profile,
        'attached',
        'redacted_reconciled',
        'builtin:redacted',
        priorAttachedItems,
        [],
        emptyFacts,
      );
      return {
        kind: 'coalesced',
        disposition: 'attached',
        action: 'redacted_reconciled',
        ruleId: 'builtin:redacted',
        commands: [cmd],
        attachedItems: priorAttachedItems,
        candidateItemIds: [],
        answersObligationIds: [],
        facts: emptyFacts,
      };
    }
    const cmd = makeTriageCommand(
      signal,
      signalRev,
      profile,
      'ignored',
      'redacted',
      'builtin:redacted',
      [],
      [],
      emptyFacts,
    );
    return {
      kind: 'ignored',
      disposition: 'ignored',
      action: 'redacted',
      ruleId: 'builtin:redacted',
      commands: [cmd],
      attachedItems: [],
      candidateItemIds: [],
      answersObligationIds: [],
      facts: emptyFacts,
    };
  }

  // Self-bot & outbound echo suppression (U-028 + owner-identity reply echo suppression!)
  const smKey = sourceMsgKey(signal.source, signal.sourceId);
  const isOutboundEcho =
    profile.selfBotSenderKeys.has(`${signal.source}\0${signal.sender.ref}`) ||
    profile.selfBotSenderRefs.has(signal.sender.ref) ||
    index.outboundMsgs.has(smKey) ||
    input.extraOutboundMsgs?.has(smKey) === true;

  if (isOutboundEcho && priorAttachedItems.length === 0) {
    const cmd = makeTriageCommand(
      signal,
      signalRev,
      profile,
      'ignored',
      'echo_dropped',
      'builtin:echo_drop',
      [],
      [],
      emptyFacts,
    );
    return {
      kind: 'ignored',
      disposition: 'ignored',
      action: 'echo_dropped',
      ruleId: 'builtin:echo_drop',
      commands: [cmd],
      attachedItems: [],
      candidateItemIds: [],
      answersObligationIds: [],
      facts: emptyFacts,
    };
  }

  // Ignored channels (U-015)
  if (profile.ignoredChannels.has(signal.channel.id) && priorAttachedItems.length === 0) {
    const cmd = makeTriageCommand(
      signal,
      signalRev,
      profile,
      'ignored',
      'ignored_channel',
      'builtin:ignored_channel',
      [],
      [],
      emptyFacts,
    );
    return {
      kind: 'ignored',
      disposition: 'ignored',
      action: 'ignored_channel',
      ruleId: 'builtin:ignored_channel',
      commands: [cmd],
      attachedItems: [],
      candidateItemIds: [],
      answersObligationIds: [],
      facts: emptyFacts,
    };
  }

  // Bot loop circuit breaker (U-027)
  const chKey = channelKey(signal.source, signal.channel.id);
  const chTail = index.channelTail.get(chKey) ?? [];
  if (isBotLoopTripped(chTail, signal, profile) && priorAttachedItems.length === 0) {
    const cmd = makeTriageCommand(
      signal,
      signalRev,
      profile,
      'inbox',
      'bot_loop_cooldown',
      'builtin:bot_loop_guard',
      [],
      [],
      emptyFacts,
    );
    return {
      kind: 'inbox',
      disposition: 'inbox',
      action: 'bot_loop_cooldown',
      ruleId: 'builtin:bot_loop_guard',
      commands: [cmd],
      attachedItems: [],
      candidateItemIds: [],
      answersObligationIds: [],
      facts: emptyFacts,
    };
  }

  // Inbound security guards (U-127 / U-128)
  const matchedGuards: string[] = [];
  let securityHold = false;
  if (effectiveBody !== null) {
    for (const guard of profile.data.routing.inboundGuards) {
      if (guard.literals.some((lit) => matchLiteral(effectiveBody, lit))) {
        matchedGuards.push(guard.tag);
        if (guard.action === 'hold') {
          securityHold = true;
        }
      }
    }
  }
  const uniqueGuards = uniqueSorted(matchedGuards);

  // Extract structured tickets from body (zero regex)
  const tickets =
    effectiveBody !== null
      ? extractTickets(effectiveBody, profile.data.lexicon.ticketTemplates)
      : [];

  const sender = resolveSenderParty(signal, profile);

  // Owner command recognition (U-098, U-099, U-101, U-104)
  if (
    !securityHold &&
    priorAttachedItems.length === 0 &&
    sender.partyId === ownerPartyId &&
    effectiveBody !== null
  ) {
    const trimmedBody = effectiveBody.normalize('NFKC').trim().toLowerCase();
    for (const ocmd of profile.data.routing.ownerCommands) {
      if (
        ocmd.channelKinds !== undefined &&
        !ocmd.channelKinds.includes(signal.channel.kind)
      ) {
        continue;
      }
      const hit = ocmd.exactMatch
        ? ocmd.triggers.some((t) => trimmedBody === t.normalize('NFKC').trim().toLowerCase())
        : ocmd.triggers.some((t) => matchLiteral(effectiveBody, t));
      if (hit) {
        const facts: TriageFacts = { tickets: [...tickets], guards: uniqueGuards };
        const action = `command:${ocmd.commandName}`;
        const cmd = makeTriageCommand(
          signal,
          signalRev,
          profile,
          'handled',
          action,
          ocmd.id,
          [],
          [],
          facts,
        );
        return {
          kind: 'command',
          disposition: 'handled',
          action,
          ruleId: ocmd.id,
          commands: [cmd],
          attachedItems: [],
          candidateItemIds: [],
          answersObligationIds: [],
          facts,
        };
      }
    }
  }

  // Deterministic 6-step coalescing:
  // Rules (1)-(4) are ALL evaluated and unioned!
  // Exclude this signal's own primary item (`sig_item:<signalId>`) when untriaged so crash recovery
  // after `item.open` never misclassifies its own newly opened thread item as an existing coalesce target.
  const selfPrimaryItemId = `sig_item:${signal.signalId}`;
  const selfInboxContPrefix = `${TRIAGE_INBOX_ITEM_ID}:${signal.signalId}:`;
  const isSelfOpenedUntriaged = (itemId: ItemId): boolean =>
    priorAttachedItems.length === 0 &&
    (itemId === selfPrimaryItemId ||
      itemId === TRIAGE_INBOX_ITEM_ID ||
      itemId.startsWith(selfInboxContPrefix));

  const matchedItemSet = new Set<ItemId>(priorAttachedItems);
  const answersObligationIds: ObligationId[] = [];
  let coalesceRuleId = 'builtin:coalesce_structural';

  // (1) Reply target -> bySourceMsg -> itemsBySignal (+ outboundMsgs)
  if (signal.refs.replyTo !== undefined) {
    const replyKey = sourceMsgKey(signal.source, signal.refs.replyTo);
    const parentSigId = index.bySourceMsg.get(replyKey);
    if (parentSigId !== undefined) {
      for (const itemId of index.itemsBySignal.get(parentSigId) ?? []) {
        if (!isSelfOpenedUntriaged(itemId) && getItem(state, itemId) !== undefined) {
          matchedItemSet.add(itemId);
        }
      }
    }
    const outRef = index.outboundMsgs.get(replyKey) ?? input.extraOutboundMsgs?.get(replyKey);
    if (
      outRef?.itemId !== undefined &&
      !isSelfOpenedUntriaged(outRef.itemId) &&
      getItem(state, outRef.itemId) !== undefined
    ) {
      matchedItemSet.add(outRef.itemId);
    }
    if (outRef?.obligationId !== undefined) {
      answersObligationIds.push(outRef.obligationId);
    }
  }

  // (2) Thread / root -> itemsByThread
  const threadRef = signal.refs.thread ?? signal.refs.root;
  if (threadRef !== undefined) {
    const tKey = threadKey(signal.source, signal.channel.id, threadRef);
    for (const itemId of index.itemsByThread.get(tKey) ?? []) {
      if (!isSelfOpenedUntriaged(itemId) && getItem(state, itemId) !== undefined) {
        matchedItemSet.add(itemId);
      }
    }
  }

  // (3) Explicit card click itemId
  if (
    signal.contentType === 'click' &&
    input.clickedItemId !== undefined &&
    !isSelfOpenedUntriaged(input.clickedItemId) &&
    getItem(state, input.clickedItemId) !== undefined
  ) {
    matchedItemSet.add(input.clickedItemId);
  }

  // (4) Ticket template matches (open or within reopen window of `now`, or latest closed for continuation)
  for (const ticket of tickets) {
    const ticketItems = (index.itemsByTicket.get(ticket) ?? []).filter(
      (id) => !isSelfOpenedUntriaged(id) && getItem(state, id) !== undefined,
    );
    const activeTicketItems = ticketItems.filter((id) =>
      isItemWithinReopenWindow(state, id, now, profile),
    );
    if (activeTicketItems.length > 0) {
      for (const itemId of activeTicketItems) {
        matchedItemSet.add(itemId);
      }
    } else if (ticketItems.length > 0) {
      // All items for this ticket closed past reopen window -> pick latest closed to emit `continues` item
      let latestId: ItemId | undefined;
      let latestClosedAt = -1;
      for (const itemId of ticketItems) {
        const closedAt = getItem(state, itemId)?.closure?.at ?? -1;
        if (
          latestId === undefined ||
          closedAt > latestClosedAt ||
          (closedAt === latestClosedAt && compareStr(itemId, latestId) > 0)
        ) {
          latestId = itemId;
          latestClosedAt = closedAt;
        }
      }
      if (latestId !== undefined) {
        matchedItemSet.add(latestId);
      }
    }
  }

  // Fallbacks (5) and (6) run ONLY when (1)-(4) and prior attachments are ALL empty
  if (matchedItemSet.size === 0) {
    // (5) Recent card click by same sender in same channel within postClickFollowupWindowMs (using sentAt)
    if (signal.sender.ref.length > 0) {
      const ck = senderChannelKey(signal.source, signal.channel.id, signal.sender.ref);
      const clickRec = index.lastClick.get(ck);
      const windowMs = profile.data.routing.coalesce.postClickFollowupWindowMs;
      if (
        clickRec !== undefined &&
        signal.sentAt >= clickRec.at &&
        signal.sentAt - clickRec.at <= windowMs &&
        getItem(state, clickRec.itemId) !== undefined
      ) {
        matchedItemSet.add(clickRec.itemId);
        coalesceRuleId = 'builtin:coalesce_post_click';
      }
    }
  }

  if (
    matchedItemSet.size === 0 &&
    profile.data.routing.coalesce.enableSingleOpenObligationDm &&
    signal.channel.kind === 'dm' &&
    sender.partyId !== undefined
  ) {
    // (6) Exactly 1 open obligation owed by sender on an item in this channel
    const channelItems = new Set(index.itemsByChannel.get(chKey) ?? []);
    const matchingObs = listObligations(state).filter(
      (ob) =>
        ob.status !== 'closed' &&
        ob.debtor === sender.partyId &&
        channelItems.has(ob.itemId),
    );
    if (matchingObs.length === 1) {
      const onlyOb = matchingObs[0];
      if (onlyOb !== undefined && getItem(state, onlyOb.itemId) !== undefined) {
        matchedItemSet.add(onlyOb.itemId);
        answersObligationIds.push(onlyOb.id);
        coalesceRuleId = 'builtin:coalesce_single_dm_obligation';
      }
    }
  }

  // Coalesced path
  if (matchedItemSet.size > 0) {
    const sortedMatched = Array.from(matchedItemSet).sort(compareStr);
    const commands: UnsentCommand[] = [];
    const finalAttachedItems: ItemId[] = [];
    const responsibleParties = new Set<PartyId>();

    for (const itemId of sortedMatched) {
      const item = getItem(state, itemId);
      if (item === undefined) continue;
      responsibleParties.add(item.responsible);

      if (item.signals.includes(signal.signalId)) {
        finalAttachedItems.push(itemId);
        continue;
      }

      if (item.status === 'open') {
        commands.push({
          id: `tri_att:${signal.signalId}:${String(signalRev)}:${itemId}`,
          type: 'item.attachSignal',
          actor: 'system',
          payload: { itemId, signal: signal.signalId },
        });
        finalAttachedItems.push(itemId);
      } else if (isItemWithinReopenWindow(state, itemId, now, profile)) {
        commands.push({
          id: `tri_reopen:${signal.signalId}:${String(signalRev)}:${itemId}`,
          type: 'item.reopen',
          actor: 'system',
          payload: { itemId },
        });
        commands.push({
          id: `tri_att:${signal.signalId}:${String(signalRev)}:${itemId}`,
          type: 'item.attachSignal',
          actor: 'system',
          payload: { itemId, signal: signal.signalId },
        });
        finalAttachedItems.push(itemId);
      } else {
        // Reopen window expired -> open a continuation item!
        const contItemId = `sig_item:${signal.signalId}:cont:${itemId}`;
        const existingCont = getItem(state, contItemId);
        if (existingCont === undefined) {
          commands.push({
            id: `tri_cont:${signal.signalId}:${String(signalRev)}:${itemId}`,
            type: 'item.open',
            actor: 'system',
            payload: {
              itemId: contItemId,
              title: buildItemTitle(signal, effectiveBody),
              responsible: securityHold ? triagePartyId : item.responsible,
              signals: [signal.signalId],
              continues: itemId,
            },
          });
        } else if (!existingCont.signals.includes(signal.signalId)) {
          commands.push({
            id: `tri_att:${signal.signalId}:${String(signalRev)}:${contItemId}`,
            type: 'item.attachSignal',
            actor: 'system',
            payload: { itemId: contItemId, signal: signal.signalId },
          });
        }
        finalAttachedItems.push(contItemId);
      }
    }

    const refCollision = responsibleParties.size >= 2;
    const facts: TriageFacts = {
      tickets: [...tickets],
      guards: uniqueGuards,
      ...(refCollision ? { refCollision: true } : {}),
    };
    const uniqueAnswers = uniqueSorted(answersObligationIds);
    const uniqueAttached = uniqueSorted(finalAttachedItems);
    commands.push(
      makeTriageCommand(
        signal,
        signalRev,
        profile,
        'attached',
        'coalesced',
        coalesceRuleId,
        uniqueAttached,
        uniqueAnswers,
        facts,
      ),
    );

    return {
      kind: 'coalesced',
      disposition: 'attached',
      action: 'coalesced',
      ruleId: coalesceRuleId,
      commands,
      attachedItems: uniqueAttached,
      candidateItemIds: [],
      answersObligationIds: uniqueAnswers,
      facts,
    };
  }

  // Ambiguity check (0 coalesced hits): find active channel candidate items where sender is
  // debtor or creditor of at least one open obligation. If >= 2 -> NEVER guess; open clarification!
  if (sender.partyId !== undefined) {
    const channelItems = index.itemsByChannel.get(chKey) ?? [];
    const candidateItems: ItemId[] = [];
    const allObs = listObligations(state);

    for (const itemId of channelItems) {
      if (itemId === TRIAGE_INBOX_ITEM_ID) continue;
      if (!isItemWithinReopenWindow(state, itemId, now, profile)) continue;
      const hasSenderObligation = allObs.some(
        (ob) =>
          ob.itemId === itemId &&
          ob.status !== 'closed' &&
          (ob.debtor === sender.partyId || ob.creditor === sender.partyId),
      );
      if (hasSenderObligation) {
        candidateItems.push(itemId);
      }
    }

    if (candidateItems.length >= 2) {
      const sortedCandidates = uniqueSorted(candidateItems);
      const commands: UnsentCommand[] = [];
      ensureExternalPartyRegistered(
        state,
        sender.partyId,
        sender.isDeclared,
        signal,
        signalRev,
        commands,
      );

      const inboxItem = getItem(state, TRIAGE_INBOX_ITEM_ID);
      let targetInboxId: ItemId = TRIAGE_INBOX_ITEM_ID;

      if (inboxItem === undefined) {
        commands.push({
          id: `tri_open_inbox:${signal.signalId}:${String(signalRev)}`,
          type: 'item.open',
          actor: 'system',
          payload: {
            itemId: TRIAGE_INBOX_ITEM_ID,
            title: 'Triage Clarification Inbox',
            responsible: triagePartyId,
            signals: [signal.signalId],
          },
        });
        commands.push({
          id: `tri_pin_inbox:${signal.signalId}:${String(signalRev)}`,
          type: 'item.pin',
          actor: 'system',
          payload: { itemId: TRIAGE_INBOX_ITEM_ID },
        });
      } else if (inboxItem.status === 'open') {
        if (!inboxItem.pinned) {
          commands.push({
            id: `tri_pin_inbox:${signal.signalId}:${String(signalRev)}`,
            type: 'item.pin',
            actor: 'system',
            payload: { itemId: TRIAGE_INBOX_ITEM_ID },
          });
        }
        if (!inboxItem.signals.includes(signal.signalId)) {
          commands.push({
            id: `tri_att_inbox:${signal.signalId}:${String(signalRev)}`,
            type: 'item.attachSignal',
            actor: 'system',
            payload: { itemId: TRIAGE_INBOX_ITEM_ID, signal: signal.signalId },
          });
        }
      } else if (isItemWithinReopenWindow(state, TRIAGE_INBOX_ITEM_ID, now, profile)) {
        commands.push({
          id: `tri_reopen_inbox:${signal.signalId}:${String(signalRev)}`,
          type: 'item.reopen',
          actor: 'system',
          payload: { itemId: TRIAGE_INBOX_ITEM_ID },
        });
        if (!inboxItem.pinned) {
          commands.push({
            id: `tri_pin_inbox:${signal.signalId}:${String(signalRev)}`,
            type: 'item.pin',
            actor: 'system',
            payload: { itemId: TRIAGE_INBOX_ITEM_ID },
          });
        }
        if (!inboxItem.signals.includes(signal.signalId)) {
          commands.push({
            id: `tri_att_inbox:${signal.signalId}:${String(signalRev)}`,
            type: 'item.attachSignal',
            actor: 'system',
            payload: { itemId: TRIAGE_INBOX_ITEM_ID, signal: signal.signalId },
          });
        }
      } else {
        // `triage:inbox` was closed past reopenWindowMs -> open a pinned continuation inbox item!
        targetInboxId = `${TRIAGE_INBOX_ITEM_ID}:${signal.signalId}:${String(signalRev)}`;
        const contInbox = getItem(state, targetInboxId);
        if (contInbox === undefined) {
          commands.push({
            id: `tri_open_inbox_cont:${signal.signalId}:${String(signalRev)}`,
            type: 'item.open',
            actor: 'system',
            payload: {
              itemId: targetInboxId,
              title: 'Triage Clarification Inbox (Continued)',
              responsible: triagePartyId,
              signals: [signal.signalId],
              continues: TRIAGE_INBOX_ITEM_ID,
            },
          });
          commands.push({
            id: `tri_pin_inbox_cont:${signal.signalId}:${String(signalRev)}`,
            type: 'item.pin',
            actor: 'system',
            payload: { itemId: targetInboxId },
          });
        } else {
          if (!contInbox.pinned) {
            commands.push({
              id: `tri_pin_inbox_cont:${signal.signalId}:${String(signalRev)}`,
              type: 'item.pin',
              actor: 'system',
              payload: { itemId: targetInboxId },
            });
          }
          if (!contInbox.signals.includes(signal.signalId)) {
            commands.push({
              id: `tri_att_inbox_cont:${signal.signalId}:${String(signalRev)}`,
              type: 'item.attachSignal',
              actor: 'system',
              payload: { itemId: targetInboxId, signal: signal.signalId },
            });
          }
        }
      }

      const clarifyObId = `sig_ob:clarify:${signal.signalId}:${String(signalRev)}`;
      const creditor = sender.partyId === triagePartyId ? ownerPartyId : triagePartyId;
      if (getObligation(state, clarifyObId) === undefined) {
        commands.push({
          id: `tri_ob_clarify:${signal.signalId}:${String(signalRev)}`,
          type: 'obligation.create',
          actor: 'system',
          payload: {
            obligationId: clarifyObId,
            itemId: targetInboxId,
            debtor: sender.partyId,
            creditor,
            owes: 'clarification',
            ladder: [],
          },
        });
      }

      const facts: TriageFacts = { tickets: [...tickets], guards: uniqueGuards };
      commands.push(
        makeTriageCommand(
          signal,
          signalRev,
          profile,
          'attached',
          'clarification',
          'builtin:ambiguity_clarification',
          [targetInboxId],
          [],
          facts,
        ),
      );

      return {
        kind: 'clarification_needed',
        disposition: 'attached',
        action: 'clarification',
        ruleId: 'builtin:ambiguity_clarification',
        commands,
        attachedItems: [targetInboxId],
        candidateItemIds: sortedCandidates,
        answersObligationIds: [],
        facts,
      };
    }
  }

  // Inbound security hold overrides routing rules and routes to triagePartyId
  const facts: TriageFacts = { tickets: [...tickets], guards: uniqueGuards };
  if (securityHold) {
    const commands: UnsentCommand[] = [];
    const itemId = `sig_item:${signal.signalId}`;
    ensureExternalPartyRegistered(
      state,
      sender.partyId,
      sender.isDeclared,
      signal,
      signalRev,
      commands,
    );
    const existingItem = getItem(state, itemId);
    if (existingItem === undefined) {
      commands.push({
        id: `tri_open:${signal.signalId}:${String(signalRev)}`,
        type: 'item.open',
        actor: 'system',
        payload: {
          itemId,
          title: `[HOLD] ${buildItemTitle(signal, effectiveBody)}`,
          responsible: triagePartyId,
          signals: [signal.signalId],
        },
      });
    } else if (!existingItem.signals.includes(signal.signalId)) {
      commands.push({
        id: `tri_att:${signal.signalId}:${String(signalRev)}:${itemId}`,
        type: 'item.attachSignal',
        actor: 'system',
        payload: { itemId, signal: signal.signalId },
      });
    }
    const holdObId = `sig_ob:${signal.signalId}:${String(signalRev)}`;
    const creditor =
      sender.partyId !== undefined && sender.partyId !== triagePartyId
        ? sender.partyId
        : ownerPartyId;
    if (creditor !== triagePartyId && getObligation(state, holdObId) === undefined) {
      commands.push({
        id: `tri_ob:${signal.signalId}:${String(signalRev)}`,
        type: 'obligation.create',
        actor: 'system',
        payload: {
          obligationId: holdObId,
          itemId,
          debtor: triagePartyId,
          creditor,
          ...(creditor !== ownerPartyId && ownerPartyId !== triagePartyId
            ? { onBehalfOf: ownerPartyId }
            : {}),
          owes: 'decision',
          ladder: [],
        },
      });
    }
    commands.push(
      makeTriageCommand(
        signal,
        signalRev,
        profile,
        'attached',
        'held',
        'builtin:inbound_guard_hold',
        [itemId],
        [],
        facts,
      ),
    );
    return {
      kind: 'held',
      disposition: 'attached',
      action: 'held',
      ruleId: 'builtin:inbound_guard_hold',
      commands,
      attachedItems: [itemId],
      candidateItemIds: [],
      answersObligationIds: [],
      facts,
    };
  }

  // Evaluate routing.triageRules in order
  const matchedRule = profile.data.routing.triageRules.find((rule) =>
    matchTriageRule(rule, signal, sender.partyId, sender.isVip, effectiveBody),
  );

  if (matchedRule === undefined || matchedRule.action === 'inbox') {
    const ruleId = matchedRule?.id ?? 'builtin:default_inbox';
    const cmd = makeTriageCommand(
      signal,
      signalRev,
      profile,
      'inbox',
      'inbox',
      ruleId,
      [],
      [],
      facts,
    );
    return {
      kind: 'inbox',
      disposition: 'inbox',
      action: 'inbox',
      ruleId,
      commands: [cmd],
      attachedItems: [],
      candidateItemIds: [],
      answersObligationIds: [],
      facts,
    };
  }

  if (matchedRule.action === 'ignore') {
    const cmd = makeTriageCommand(
      signal,
      signalRev,
      profile,
      'ignored',
      'ignored',
      matchedRule.id,
      [],
      [],
      facts,
    );
    return {
      kind: 'ignored',
      disposition: 'ignored',
      action: 'ignored',
      ruleId: matchedRule.id,
      commands: [cmd],
      attachedItems: [],
      candidateItemIds: [],
      answersObligationIds: [],
      facts,
    };
  }

  if (matchedRule.action === 'deliver') {
    const targetPartyId = matchedRule.targetPartyId ?? triagePartyId;
    const cmd = makeTriageCommand(
      signal,
      signalRev,
      profile,
      'handled',
      'delivered',
      matchedRule.id,
      [],
      [],
      facts,
    );
    return {
      kind: 'delivered',
      disposition: 'handled',
      action: 'delivered',
      ruleId: matchedRule.id,
      commands: [cmd],
      attachedItems: [],
      candidateItemIds: [],
      answersObligationIds: [],
      deliverToPartyId: targetPartyId,
      facts,
    };
  }

  if (matchedRule.action === 'auto_reply') {
    const cmd = makeTriageCommand(
      signal,
      signalRev,
      profile,
      'handled',
      'auto_replied',
      matchedRule.id,
      [],
      [],
      facts,
    );
    return {
      kind: 'auto_reply',
      disposition: 'handled',
      action: 'auto_replied',
      ruleId: matchedRule.id,
      commands: [cmd],
      attachedItems: [],
      candidateItemIds: [],
      answersObligationIds: [],
      ...(matchedRule.autoReplyTemplate !== undefined
        ? { autoReplyTemplate: matchedRule.autoReplyTemplate }
        : {}),
      facts,
    };
  }

  // `open_item` or `hold`
  const responsible =
    matchedRule.action === 'hold' ? triagePartyId : (matchedRule.targetPartyId ?? triagePartyId);
  const itemId = `sig_item:${signal.signalId}`;
  const commands: UnsentCommand[] = [];

  ensureExternalPartyRegistered(
    state,
    sender.partyId,
    sender.isDeclared,
    signal,
    signalRev,
    commands,
  );

  const existingItem = getItem(state, itemId);
  if (existingItem === undefined) {
    commands.push({
      id: `tri_open:${signal.signalId}:${String(signalRev)}`,
      type: 'item.open',
      actor: 'system',
      payload: {
        itemId,
        title: buildItemTitle(signal, effectiveBody),
        responsible,
        signals: [signal.signalId],
      },
    });
  } else if (!existingItem.signals.includes(signal.signalId)) {
    commands.push({
      id: `tri_att:${signal.signalId}:${String(signalRev)}:${itemId}`,
      type: 'item.attachSignal',
      actor: 'system',
      payload: { itemId, signal: signal.signalId },
    });
  }

  const openObId = `sig_ob:${signal.signalId}:${String(signalRev)}`;
  const creditor =
    sender.partyId !== undefined && sender.partyId !== responsible
      ? sender.partyId
      : ownerPartyId;
  if (creditor !== responsible && getObligation(state, openObId) === undefined) {
    commands.push({
      id: `tri_ob:${signal.signalId}:${String(signalRev)}`,
      type: 'obligation.create',
      actor: 'system',
      payload: {
        obligationId: openObId,
        itemId,
        debtor: responsible,
        creditor,
        ...(creditor !== ownerPartyId && ownerPartyId !== responsible
          ? { onBehalfOf: ownerPartyId }
          : {}),
        owes: matchedRule.owes ?? 'response',
        ...(matchedRule.responseBudgetMs !== undefined
          ? { responseBudgetMs: matchedRule.responseBudgetMs }
          : {}),
        ...(matchedRule.outcomeBudgetMs !== undefined
          ? { outcomeBudgetMs: matchedRule.outcomeBudgetMs }
          : {}),
        ...(matchedRule.claimWindowMs !== undefined
          ? { claimWindowMs: matchedRule.claimWindowMs }
          : {}),
        ...(matchedRule.ladder !== undefined ? { ladder: matchedRule.ladder } : {}),
      },
    });
  }

  const action = matchedRule.action === 'hold' ? 'held' : 'opened';
  commands.push(
    makeTriageCommand(
      signal,
      signalRev,
      profile,
      'attached',
      action,
      matchedRule.id,
      [itemId],
      [],
      facts,
    ),
  );

  return {
    kind: matchedRule.action === 'hold' ? 'held' : 'opened',
    disposition: 'attached',
    action,
    ruleId: matchedRule.id,
    commands,
    attachedItems: [itemId],
    candidateItemIds: [],
    answersObligationIds: [],
    facts,
  };
}
