import type {
  Event,
  ItemId,
  ObligationId,
  SignalChannel,
  SignalContentType,
  SignalId,
  SignalRefs,
  SignalSender,
} from '@sheepdog/kernel';

const MAX_CHANNEL_TAIL_ENTRIES = 32;

export interface SignalFacts {
  readonly signalId: SignalId;
  readonly source: string;
  readonly sourceId: string;
  readonly channel: SignalChannel;
  readonly sender: SignalSender;
  readonly sentAt: number;
  readonly refs: SignalRefs;
  readonly contentType: SignalContentType;
  readonly rev: number;
  readonly redacted: boolean;
}

export interface ChannelTailEntry {
  readonly senderRef: string;
  readonly senderKind: SignalSender['kind'];
  readonly sentAt: number;
}

export interface LastClickRecord {
  readonly itemId: ItemId;
  readonly at: number;
}

export interface OutboundMsgRef {
  readonly itemId?: ItemId;
  readonly obligationId?: ObligationId;
}

/**
 * Pure event-sourced read model built strictly by folding `Event[]` (zero body inspection).
 * All indexed maps use `Map` / `Set` to guarantee immunity to prototype-polluting keys.
 */
export interface TriageIndex {
  readonly seq: number;
  readonly signals: ReadonlyMap<SignalId, SignalFacts>;
  readonly bySourceMsg: ReadonlyMap<string, SignalId>;
  readonly itemsBySignal: ReadonlyMap<SignalId, readonly ItemId[]>;
  readonly itemsByChannel: ReadonlyMap<string, readonly ItemId[]>;
  readonly itemsByThread: ReadonlyMap<string, readonly ItemId[]>;
  readonly itemsByTicket: ReadonlyMap<string, readonly ItemId[]>;
  readonly channelTail: ReadonlyMap<string, readonly ChannelTailEntry[]>;
  readonly lastClick: ReadonlyMap<string, LastClickRecord>;
  readonly outboundMsgs: ReadonlyMap<string, OutboundMsgRef>;
  readonly triagedRevs: ReadonlyMap<SignalId, number>;
  readonly triagedItemsBySignal: ReadonlyMap<SignalId, readonly ItemId[]>;
}

export function sourceMsgKey(source: string, sourceId: string): string {
  return `${source}\0${sourceId}`;
}

export function channelKey(source: string, channelId: string): string {
  return `${source}\0${channelId}`;
}

export function threadKey(source: string, channelId: string, threadId: string): string {
  return `${source}\0${channelId}\0${threadId}`;
}

export function senderChannelKey(source: string, channelId: string, senderRef: string): string {
  return `${source}\0${channelId}\0${senderRef}`;
}

function appendUniqueSorted(
  existing: readonly ItemId[] | undefined,
  itemId: ItemId,
): readonly ItemId[] {
  if (existing === undefined) {
    return [itemId];
  }
  if (existing.includes(itemId)) {
    return existing;
  }
  return [...existing, itemId].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function addItemToMap(
  map: ReadonlyMap<string, readonly ItemId[]>,
  key: string,
  itemId: ItemId,
): ReadonlyMap<string, readonly ItemId[]> {
  const prev = map.get(key);
  const next = appendUniqueSorted(prev, itemId);
  if (next === prev) {
    return map;
  }
  const cloned = new Map(map);
  cloned.set(key, next);
  return cloned;
}

function indexSignalAttachment(
  index: TriageIndex,
  signalId: SignalId,
  itemId: ItemId,
): TriageIndex {
  const itemsBySignal = addItemToMap(index.itemsBySignal, signalId, itemId);
  const sig = index.signals.get(signalId);
  if (sig === undefined) {
    return itemsBySignal === index.itemsBySignal ? index : { ...index, itemsBySignal };
  }

  const itemsByChannel = addItemToMap(
    index.itemsByChannel,
    channelKey(sig.source, sig.channel.id),
    itemId,
  );
  let itemsByThread = index.itemsByThread;
  const threadRef = sig.refs.thread ?? sig.refs.root;
  if (threadRef !== undefined) {
    itemsByThread = addItemToMap(
      itemsByThread,
      threadKey(sig.source, sig.channel.id, threadRef),
      itemId,
    );
  }
  let lastClick = index.lastClick;
  if (sig.contentType === 'click' && sig.sender.ref.length > 0) {
    const ck = senderChannelKey(sig.source, sig.channel.id, sig.sender.ref);
    const prevClick = lastClick.get(ck);
    if (prevClick === undefined || sig.sentAt >= prevClick.at) {
      const nextClicks = new Map(lastClick);
      nextClicks.set(ck, { itemId, at: sig.sentAt });
      lastClick = nextClicks;
    }
  }

  return {
    ...index,
    itemsBySignal,
    itemsByChannel,
    itemsByThread,
    lastClick,
  };
}

export function createEmptyTriageIndex(): TriageIndex {
  return {
    seq: 0,
    signals: new Map(),
    bySourceMsg: new Map(),
    itemsBySignal: new Map(),
    itemsByChannel: new Map(),
    itemsByThread: new Map(),
    itemsByTicket: new Map(),
    channelTail: new Map(),
    lastClick: new Map(),
    outboundMsgs: new Map(),
    triagedRevs: new Map(),
    triagedItemsBySignal: new Map(),
  };
}

/**
 * Pure helper to register an outbound message ref into `TriageIndex` (seam for Spec 006
 * outbound effect events and tests).
 */
export function withOutboundMessageRef(
  index: TriageIndex,
  source: string,
  sourceId: string,
  ref: OutboundMsgRef,
): TriageIndex {
  const next = new Map(index.outboundMsgs);
  next.set(sourceMsgKey(source, sourceId), ref);
  return { ...index, outboundMsgs: next };
}

/**
 * Pure incremental fold over kernel events. Replaying any event prefix from
 * `createEmptyTriageIndex()` produces a `deepEqual` index to incremental folding.
 */
export function evolveTriageIndex(
  index: TriageIndex,
  event: Event,
  seq: number,
): TriageIndex {
  const base: TriageIndex = { ...index, seq };

  switch (event.type) {
    case 'signal.recorded': {
      const s = event.payload.skeleton;
      const facts: SignalFacts = {
        signalId: s.signalId,
        source: s.source,
        sourceId: s.sourceId,
        channel: { id: s.channel.id, kind: s.channel.kind },
        sender: {
          ref: s.sender.ref,
          kind: s.sender.kind,
          ...(s.sender.org !== undefined ? { org: s.sender.org } : {}),
        },
        sentAt: s.sentAt,
        refs: {
          ...(s.refs.replyTo !== undefined ? { replyTo: s.refs.replyTo } : {}),
          ...(s.refs.thread !== undefined ? { thread: s.refs.thread } : {}),
          ...(s.refs.root !== undefined ? { root: s.refs.root } : {}),
          mentions: [...s.refs.mentions],
        },
        contentType: s.contentType,
        rev: 1,
        redacted: false,
      };
      const nextSignals = new Map(base.signals);
      nextSignals.set(s.signalId, facts);

      const nextBySourceMsg = new Map(base.bySourceMsg);
      nextBySourceMsg.set(sourceMsgKey(s.source, s.sourceId), s.signalId);

      // Update bounded per-channel sender tail (sorted by sentAt to tolerate out-of-order adapters!)
      const chKey = channelKey(s.source, s.channel.id);
      const prevTail = base.channelTail.get(chKey) ?? [];
      const nextEntries: ChannelTailEntry[] = [
        ...prevTail,
        { senderRef: s.sender.ref, senderKind: s.sender.kind, sentAt: s.sentAt },
      ].sort((a, b) => a.sentAt - b.sentAt);
      const boundedTail =
        nextEntries.length > MAX_CHANNEL_TAIL_ENTRIES
          ? nextEntries.slice(nextEntries.length - MAX_CHANNEL_TAIL_ENTRIES)
          : nextEntries;
      const nextChannelTail = new Map(base.channelTail);
      nextChannelTail.set(chKey, boundedTail);

      let updated: TriageIndex = {
        ...base,
        signals: nextSignals,
        bySourceMsg: nextBySourceMsg,
        channelTail: nextChannelTail,
      };

      // If any item already referenced this signalId before signal.recorded arrived (out-of-order), backfill indexes
      const alreadyAttachedItems = base.itemsBySignal.get(s.signalId);
      if (alreadyAttachedItems !== undefined) {
        for (const itemId of alreadyAttachedItems) {
          updated = indexSignalAttachment(updated, s.signalId, itemId);
        }
      }

      return updated;
    }

    case 'signal.revised': {
      const prev = base.signals.get(event.payload.signalId);
      if (prev === undefined) {
        return base;
      }
      const nextSignals = new Map(base.signals);
      nextSignals.set(prev.signalId, { ...prev, rev: prev.rev + 1 });
      return { ...base, signals: nextSignals };
    }

    case 'signal.redacted': {
      const prev = base.signals.get(event.payload.signalId);
      if (prev === undefined) {
        return base;
      }
      const nextSignals = new Map(base.signals);
      nextSignals.set(prev.signalId, { ...prev, redacted: true });
      return { ...base, signals: nextSignals };
    }

    case 'item.opened': {
      let cur = base;
      for (const sigId of event.payload.signals) {
        cur = indexSignalAttachment(cur, sigId, event.payload.itemId);
      }
      return cur;
    }

    case 'item.signalAttached': {
      return indexSignalAttachment(base, event.payload.signal, event.payload.itemId);
    }

    case 'signal.triaged': {
      const p = event.payload;
      const nextTriagedRevs = new Map(base.triagedRevs);
      nextTriagedRevs.set(p.signalId, p.signalRev);

      const nextTriagedItems = new Map(base.triagedItemsBySignal);
      nextTriagedItems.set(p.signalId, [...p.items]);

      let nextItemsByTicket = base.itemsByTicket;
      for (const ticket of p.facts.tickets) {
        for (const itemId of p.items) {
          nextItemsByTicket = addItemToMap(nextItemsByTicket, ticket, itemId);
        }
      }

      return {
        ...base,
        triagedRevs: nextTriagedRevs,
        triagedItemsBySignal: nextTriagedItems,
        itemsByTicket: nextItemsByTicket,
      };
    }

    default:
      return base;
  }
}

export function rebuildTriageIndex(
  events: readonly { readonly seq: number; readonly event: Event }[],
): TriageIndex {
  let idx = createEmptyTriageIndex();
  for (const entry of events) {
    idx = evolveTriageIndex(idx, entry.event, entry.seq);
  }
  return idx;
}
