import { assertNever, compareIds } from './helpers.js';
import {
  cloneOwnDict,
  defineOwnProp,
  deleteById,
  emptyIdMap,
  getById,
  isEmptyIdMap,
  keysOf,
  readOwnProp,
  setById,
  setManyById,
  valuesOf,
  type IdMap,
} from './records.js';
import type {
  Delivery,
  DeliveryId,
  Event,
  Grant,
  GrantId,
  Item,
  ItemId,
  Obligation,
  ObligationId,
  Party,
  PartyId,
  SessionBinding,
  SignalId,
  SignalState,
  State,
} from './schemas.js';

interface ObligationMeta {
  readonly childHolderCounts: Readonly<Record<string, number>>;
  readonly holders: readonly string[];
}

interface ObligationGraph {
  readonly metaById: IdMap<ObligationMeta>;
  readonly openChildrenByParent: IdMap<IdMap<true>>;
  readonly openObligationsByItem: IdMap<IdMap<true>>;
}

const obligationGraphCache = new WeakMap<IdMap<Obligation>, ObligationGraph>();

export const MAX_OBLIGATION_DEPTH = 32;

export function getObligationLayer(state: State, obligationId: string): number {
  let layer = 0;
  let curr = getById(state.obligations, obligationId);
  while (curr !== undefined && layer <= MAX_OBLIGATION_DEPTH + 1) {
    layer += 1;
    curr = curr.parent !== undefined ? getById(state.obligations, curr.parent) : undefined;
  }
  return layer;
}

export function initialState(): State {
  const obligations = emptyIdMap<Obligation>();
  obligationGraphCache.set(obligations, {
    metaById: emptyIdMap<ObligationMeta>(),
    openChildrenByParent: emptyIdMap<IdMap<true>>(),
    openObligationsByItem: emptyIdMap<IdMap<true>>(),
  });
  return {
    policy: null,
    lastTickAt: null,
    parties: emptyIdMap<Party>(),
    items: emptyIdMap<Item>(),
    obligations,
    grants: emptyIdMap<Grant>(),
    signals: emptyIdMap<SignalState>(),
    deliveries: emptyIdMap<Delivery>(),
    sessions: emptyIdMap<SessionBinding>(),
    bodiesExpiredBefore: null,
  };
}

export function getParty(state: State, partyId: PartyId): Party | undefined {
  return getById(state.parties, partyId);
}

export function getItem(state: State, itemId: ItemId): Item | undefined {
  return getById(state.items, itemId);
}

export function getObligation(
  state: State,
  obligationId: ObligationId,
): Obligation | undefined {
  return getById(state.obligations, obligationId);
}

export function getGrant(state: State, grantId: GrantId): Grant | undefined {
  return getById(state.grants, grantId);
}

export function getSignal(state: State, signalId: SignalId): SignalState | undefined {
  return getById(state.signals, signalId);
}

export function getDelivery(state: State, deliveryId: DeliveryId): Delivery | undefined {
  return getById(state.deliveries, deliveryId);
}

export function getSession(state: State, hostSessionRef: string): SessionBinding | undefined {
  return getById(state.sessions, hostSessionRef);
}

export function listSignalIds(state: State): SignalId[] {
  return keysOf(state.signals);
}

export function listSignals(state: State): Array<SignalState & { readonly id: SignalId }> {
  return keysOf(state.signals)
    .sort(compareIds)
    .flatMap((id) => {
      const sig = getById(state.signals, id);
      return sig !== undefined ? [{ id, ...sig }] : [];
    });
}

export function listDeliveries(state: State): Delivery[] {
  return valuesOf(state.deliveries);
}

export function listSessions(state: State): SessionBinding[] {
  return valuesOf(state.sessions);
}

export function listParties(state: State): Party[] {
  return valuesOf(state.parties);
}

export function listItems(state: State): Item[] {
  return valuesOf(state.items);
}

export function listObligations(state: State): Obligation[] {
  return valuesOf(state.obligations);
}

export function listGrants(state: State): Grant[] {
  return valuesOf(state.grants);
}

function sortedPositiveKeys(counts: Readonly<Record<string, number>>): string[] {
  const out: string[] = [];
  for (const key of Object.keys(counts)) {
    const val = readOwnProp(counts, key);
    if (val !== undefined && val > 0) {
      out.push(key);
    }
  }
  return out.sort(compareIds);
}

function computeNodeHolders(
  ob: Obligation,
  childHolderCounts: Readonly<Record<string, number>>,
): readonly string[] {
  if (ob.status === 'closed') {
    return [];
  }
  if (ob.status === 'claimed') {
    return [ob.creditor];
  }
  const union = sortedPositiveKeys(childHolderCounts);
  return union.length > 0 ? union : [ob.debtor];
}

function addIdToNestedSet(
  outer: IdMap<IdMap<true>>,
  groupKey: string,
  memberId: string,
): IdMap<IdMap<true>> {
  const existing = getById(outer, groupKey) ?? emptyIdMap<true>();
  return setById(outer, groupKey, setById(existing, memberId, true));
}

function removeIdFromNestedSet(
  outer: IdMap<IdMap<true>>,
  groupKey: string,
  memberId: string,
): IdMap<IdMap<true>> {
  const existing = getById(outer, groupKey);
  if (existing === undefined) {
    return outer;
  }
  const nextInner = deleteById(existing, memberId);
  if (isEmptyIdMap(nextInner)) {
    return deleteById(outer, groupKey);
  }
  return setById(outer, groupKey, nextInner);
}

function rebuildObligationGraph(obligations: IdMap<Obligation>): ObligationGraph {
  const allObs = valuesOf(obligations);
  const itemEntries: Array<readonly [string, IdMap<true>]> = [];
  const childEntries: Array<readonly [string, IdMap<true>]> = [];
  const itemBuckets: Record<string, string[]> = {};
  const childBuckets: Record<string, string[]> = {};

  for (const ob of allObs) {
    if (ob.status !== 'closed') {
      const itemList = readOwnProp(itemBuckets, ob.itemId) ?? [];
      itemList.push(ob.id);
      defineOwnProp(itemBuckets, ob.itemId, itemList);

      if (ob.parent !== undefined) {
        const childList = readOwnProp(childBuckets, ob.parent) ?? [];
        childList.push(ob.id);
        defineOwnProp(childBuckets, ob.parent, childList);
      }
    }
  }

  for (const itemId of Object.keys(itemBuckets)) {
    const ids = readOwnProp(itemBuckets, itemId) ?? [];
    itemEntries.push([
      itemId,
      setManyById(
        emptyIdMap<true>(),
        ids.map((id) => [id, true] as const),
      ),
    ]);
  }

  for (const parentId of Object.keys(childBuckets)) {
    const ids = readOwnProp(childBuckets, parentId) ?? [];
    childEntries.push([
      parentId,
      setManyById(
        emptyIdMap<true>(),
        ids.map((id) => [id, true] as const),
      ),
    ]);
  }

  const openObligationsByItem = setManyById(emptyIdMap<IdMap<true>>(), itemEntries);
  const openChildrenByParent = setManyById(emptyIdMap<IdMap<true>>(), childEntries);

  const computedMeta: Record<string, ObligationMeta> = {};

  const computeRecursive = (obId: string): ObligationMeta => {
    const cached = readOwnProp(computedMeta, obId);
    if (cached !== undefined) {
      return cached;
    }
    const ob = getById(obligations, obId);
    if (ob === undefined) {
      return { childHolderCounts: {}, holders: [] };
    }

    const openChildren = readOwnProp(childBuckets, obId) ?? [];
    const childHolderCounts: Record<string, number> = {};
    for (const childId of openChildren) {
      const childMeta = computeRecursive(childId);
      for (const holder of childMeta.holders) {
        const prev = readOwnProp(childHolderCounts, holder) ?? 0;
        defineOwnProp(childHolderCounts, holder, prev + 1);
      }
    }

    const holders = computeNodeHolders(ob, childHolderCounts);
    const meta: ObligationMeta = {
      childHolderCounts,
      holders,
    };
    defineOwnProp(computedMeta, obId, meta);
    return meta;
  };

  const metaEntries: Array<readonly [string, ObligationMeta]> = [];
  for (const ob of allObs) {
    metaEntries.push([ob.id, computeRecursive(ob.id)]);
  }

  return {
    metaById: setManyById(emptyIdMap<ObligationMeta>(), metaEntries),
    openChildrenByParent,
    openObligationsByItem,
  };
}

function getObligationGraph(obligations: IdMap<Obligation>): ObligationGraph {
  const cached = obligationGraphCache.get(obligations);
  if (cached !== undefined) {
    return cached;
  }
  const built = rebuildObligationGraph(obligations);
  obligationGraphCache.set(obligations, built);
  return built;
}

export function getOpenObligationIdsForItem(state: State, itemId: ItemId): string[] {
  const graph = getObligationGraph(state.obligations);
  const set = getById(graph.openObligationsByItem, itemId);
  if (set === undefined) {
    return [];
  }
  return keysOf(set).sort(compareIds);
}

export function getOpenChildObligationIds(state: State, parentId: ObligationId): string[] {
  const graph = getObligationGraph(state.obligations);
  const set = getById(graph.openChildrenByParent, parentId);
  if (set === undefined) {
    return [];
  }
  return keysOf(set).sort(compareIds);
}

export function getObligationHolders(state: State, obligationId: ObligationId): readonly string[] {
  const graph = getObligationGraph(state.obligations);
  const meta = getById(graph.metaById, obligationId);
  return meta !== undefined ? meta.holders : [];
}

function syncSingleStopwatch(ob: Obligation, shouldRun: boolean, at: number): Obligation | null {
  if (shouldRun && ob.stopwatchRunningSince === null) {
    return {
      ...ob,
      stopwatchRunningSince: at,
    };
  }
  if (!shouldRun && ob.stopwatchRunningSince !== null) {
    const elapsedDelta = Math.max(0, at - ob.stopwatchRunningSince);
    return {
      ...ob,
      elapsedActiveMs: ob.elapsedActiveMs + elapsedDelta,
      stopwatchRunningSince: null,
    };
  }
  return null;
}

function updateObligationsMetadataOnly(
  obligations: IdMap<Obligation>,
  updatedOb: Obligation,
): IdMap<Obligation> {
  const prevGraph = getObligationGraph(obligations);
  const nextObligations = setById(obligations, updatedOb.id, updatedOb);
  obligationGraphCache.set(nextObligations, prevGraph);
  return nextObligations;
}

function updateObligationsStructural(
  obligations: IdMap<Obligation>,
  prevOb: Obligation | undefined,
  nextOb: Obligation,
  at: number,
): IdMap<Obligation> {
  const prevGraph = getObligationGraph(obligations);
  const prevMeta = prevOb !== undefined ? getById(prevGraph.metaById, prevOb.id) : undefined;
  const oldHolders = prevMeta?.holders ?? [];
  const childHolderCounts = prevMeta?.childHolderCounts ?? {};

  const newHolders = computeNodeHolders(nextOb, childHolderCounts);
  const shouldRunSelf = nextOb.status === 'open' && newHolders.includes(nextOb.debtor);
  const syncedSelf = syncSingleStopwatch(nextOb, shouldRunSelf, at) ?? nextOb;

  const obUpdates: Array<readonly [string, Obligation]> = [[syncedSelf.id, syncedSelf]];
  const metaUpdates: Array<readonly [string, ObligationMeta]> = [
    [
      syncedSelf.id,
      {
        childHolderCounts,
        holders: newHolders,
      },
    ],
  ];

  let nextOpenByItem = prevGraph.openObligationsByItem;
  let nextOpenByParent = prevGraph.openChildrenByParent;

  if (prevOb === undefined && syncedSelf.status !== 'closed') {
    nextOpenByItem = addIdToNestedSet(nextOpenByItem, syncedSelf.itemId, syncedSelf.id);
    if (syncedSelf.parent !== undefined) {
      nextOpenByParent = addIdToNestedSet(nextOpenByParent, syncedSelf.parent, syncedSelf.id);
    }
  } else if (
    prevOb !== undefined &&
    prevOb.status !== 'closed' &&
    syncedSelf.status === 'closed'
  ) {
    nextOpenByItem = removeIdFromNestedSet(nextOpenByItem, syncedSelf.itemId, syncedSelf.id);
    if (syncedSelf.parent !== undefined) {
      nextOpenByParent = removeIdFromNestedSet(nextOpenByParent, syncedSelf.parent, syncedSelf.id);
    }
  }

  let removed = oldHolders.filter((h) => !newHolders.includes(h));
  let added = newHolders.filter((h) => !oldHolders.includes(h));
  let currId = syncedSelf.parent;

  while (currId !== undefined && (removed.length > 0 || added.length > 0)) {
    const currOb = getById(obligations, currId);
    const currMeta = getById(prevGraph.metaById, currId);
    if (currOb === undefined || currMeta === undefined) {
      break;
    }

    const nextCounts = cloneOwnDict(currMeta.childHolderCounts);

    for (const h of removed) {
      const prevCount = readOwnProp(nextCounts, h) ?? 0;
      if (prevCount <= 1) {
        delete nextCounts[h];
      } else {
        defineOwnProp(nextCounts, h, prevCount - 1);
      }
    }
    for (const h of added) {
      const prevCount = readOwnProp(nextCounts, h) ?? 0;
      defineOwnProp(nextCounts, h, prevCount + 1);
    }

    const currNewHolders = computeNodeHolders(currOb, nextCounts);
    metaUpdates.push([
      currId,
      {
        childHolderCounts: nextCounts,
        holders: currNewHolders,
      },
    ]);

    if (currOb.status !== 'closed') {
      const currShouldRun =
        currOb.status === 'open' && currNewHolders.includes(currOb.debtor);
      const syncedAncestor = syncSingleStopwatch(currOb, currShouldRun, at);
      if (syncedAncestor !== null) {
        obUpdates.push([currId, syncedAncestor]);
      }
    }

    const nextRemoved = currMeta.holders.filter((h) => !currNewHolders.includes(h));
    const nextAdded = currNewHolders.filter((h) => !currMeta.holders.includes(h));
    removed = nextRemoved;
    added = nextAdded;
    currId = currOb.parent;
  }

  const nextObligations = setManyById(obligations, obUpdates);
  const nextMetaById = setManyById(prevGraph.metaById, metaUpdates);
  obligationGraphCache.set(nextObligations, {
    metaById: nextMetaById,
    openChildrenByParent: nextOpenByParent,
    openObligationsByItem: nextOpenByItem,
  });

  return nextObligations;
}

function getRequiredItem(state: State, itemId: string, eventType: string): Item {
  const item = getById(state.items, itemId);
  if (item === undefined) {
    throw new Error(`Cannot evolve ${eventType}: missing item '${itemId}'`);
  }
  return item;
}

function getRequiredObligation(state: State, obligationId: string, eventType: string): Obligation {
  const ob = getById(state.obligations, obligationId);
  if (ob === undefined) {
    throw new Error(`Cannot evolve ${eventType}: missing obligation '${obligationId}'`);
  }
  return ob;
}

function getRequiredDelivery(state: State, deliveryId: string, eventType: string): Delivery {
  const del = getById(state.deliveries, deliveryId);
  if (del === undefined) {
    throw new Error(`Cannot evolve ${eventType}: missing delivery '${deliveryId}'`);
  }
  return del;
}

function withItemLastActivity(
  items: IdMap<Item>,
  itemId: string,
  at: number,
  eventType: string,
): IdMap<Item> {
  const item = getById(items, itemId);
  if (item === undefined) {
    throw new Error(`Cannot evolve ${eventType}: missing item '${itemId}'`);
  }
  return setById(items, itemId, {
    ...item,
    lastActivityAt: at,
  });
}

export function evolve(state: State, event: Event): State {
  switch (event.type) {
    case 'clock.ticked': {
      return {
        ...state,
        lastTickAt: event.at,
      };
    }

    case 'policy.applied': {
      return {
        ...state,
        policy: {
          version: event.payload.version,
          params: {
            archiveAfterMs: event.payload.params.archiveAfterMs,
            reopenWindowMs: event.payload.params.reopenWindowMs,
            defaultClaimWindowMs: event.payload.params.defaultClaimWindowMs,
          },
        },
      };
    }

    case 'party.registered': {
      return {
        ...state,
        parties: setById(state.parties, event.payload.partyId, {
          id: event.payload.partyId,
          rev: 1,
          kind: event.payload.kind,
          roles: [...event.payload.roles],
          registeredAt: event.at,
        }),
      };
    }

    case 'party.rolesUpdated': {
      const party = getById(state.parties, event.payload.partyId);
      if (party === undefined) {
        throw new Error(`Cannot evolve ${event.type}: missing party '${event.payload.partyId}'`);
      }
      return {
        ...state,
        parties: setById(state.parties, party.id, {
          ...party,
          rev: party.rev + 1,
          roles: [...event.payload.roles],
        }),
      };
    }

    case 'item.opened': {
      const nextItem: Item = {
        id: event.payload.itemId,
        title: event.payload.title,
        rev: 1,
        status: 'open',
        pinned: false,
        responsible: event.payload.responsible,
        openedBy: event.actor,
        openedAt: event.at,
        lastActivityAt: event.at,
        signals: [...event.payload.signals],
        ...(event.payload.continues !== undefined ? { continues: event.payload.continues } : {}),
      };
      return {
        ...state,
        items: setById(state.items, nextItem.id, nextItem),
      };
    }

    case 'item.signalAttached': {
      const item = getRequiredItem(state, event.payload.itemId, event.type);
      return {
        ...state,
        items: setById(state.items, item.id, {
          ...item,
          rev: item.rev + 1,
          lastActivityAt: event.at,
          signals: [...item.signals, event.payload.signal],
        }),
      };
    }

    case 'item.handedOff': {
      const item = getRequiredItem(state, event.payload.itemId, event.type);
      return {
        ...state,
        items: setById(state.items, item.id, {
          ...item,
          rev: item.rev + 1,
          lastActivityAt: event.at,
          responsible: event.payload.to,
        }),
      };
    }

    case 'item.pinned': {
      const item = getRequiredItem(state, event.payload.itemId, event.type);
      return {
        ...state,
        items: setById(state.items, item.id, {
          ...item,
          rev: item.rev + 1,
          lastActivityAt: event.at,
          pinned: true,
        }),
      };
    }

    case 'item.unpinned': {
      const item = getRequiredItem(state, event.payload.itemId, event.type);
      return {
        ...state,
        items: setById(state.items, item.id, {
          ...item,
          rev: item.rev + 1,
          lastActivityAt: event.at,
          pinned: false,
        }),
      };
    }

    case 'item.closed': {
      const item = getRequiredItem(state, event.payload.itemId, event.type);
      return {
        ...state,
        items: setById(state.items, item.id, {
          ...item,
          rev: item.rev + 1,
          status: 'closed',
          lastActivityAt: event.at,
          closure: {
            kind: event.payload.kind,
            at: event.at,
            by: event.actor,
          },
        }),
      };
    }

    case 'item.reopened': {
      const item = getRequiredItem(state, event.payload.itemId, event.type);
      const { closure: _removedClosure, ...rest } = item;
      return {
        ...state,
        items: setById(state.items, item.id, {
          ...rest,
          rev: item.rev + 1,
          status: 'open',
          lastActivityAt: event.at,
        }),
      };
    }

    case 'item.stopped': {
      const item = getRequiredItem(state, event.payload.itemId, event.type);
      return {
        ...state,
        items: setById(state.items, item.id, {
          ...item,
          rev: item.rev + 1,
          lastActivityAt: event.at,
          stop: {
            at: event.at,
            by: event.actor,
            reasonCode: event.payload.reasonCode,
            ...(event.payload.causeSignalId !== undefined
              ? { causeSignalId: event.payload.causeSignalId }
              : {}),
          },
        }),
      };
    }

    case 'item.resumed': {
      const item = getRequiredItem(state, event.payload.itemId, event.type);
      const { stop: _removedStop, ...rest } = item;
      return {
        ...state,
        items: setById(state.items, item.id, {
          ...rest,
          rev: item.rev + 1,
          lastActivityAt: event.at,
        }),
      };
    }

    case 'obligation.created': {
      const p = event.payload;
      const nextOb: Obligation = {
        id: p.obligationId,
        itemId: p.itemId,
        rev: 1,
        debtor: p.debtor,
        creditor: p.creditor,
        owes: p.owes,
        status: 'open',
        claimWindowMs: p.claimWindowMs,
        ladder: p.ladder.map((step) => ({
          afterMs: step.afterMs,
          action: step.action,
          ...(step.to !== undefined ? { to: step.to } : {}),
        })),
        createdAt: event.at,
        elapsedActiveMs: 0,
        stopwatchRunningSince: event.at,
        responseOverdue: false,
        dunnedSteps: 0,
        ...(p.onBehalfOf !== undefined ? { onBehalfOf: p.onBehalfOf } : {}),
        ...(p.parent !== undefined ? { parent: p.parent } : {}),
        ...(p.responseBudgetMs !== undefined ? { responseBudgetMs: p.responseBudgetMs } : {}),
        ...(p.outcomeBudgetMs !== undefined ? { outcomeBudgetMs: p.outcomeBudgetMs } : {}),
      };
      return {
        ...state,
        items: withItemLastActivity(state.items, p.itemId, event.at, event.type),
        obligations: updateObligationsStructural(state.obligations, undefined, nextOb, event.at),
      };
    }

    case 'obligation.responded': {
      const ob = getRequiredObligation(state, event.payload.obligationId, event.type);
      return {
        ...state,
        items: withItemLastActivity(state.items, ob.itemId, event.at, event.type),
        obligations: updateObligationsMetadataOnly(state.obligations, {
          ...ob,
          rev: ob.rev + 1,
          respondedAt: ob.respondedAt ?? event.at,
        }),
      };
    }

    case 'obligation.claimed': {
      const ob = getRequiredObligation(state, event.payload.obligationId, event.type);
      const nextOb: Obligation = {
        ...ob,
        rev: ob.rev + 1,
        status: 'claimed',
        claimedAt: event.at,
        claimSource: event.payload.source,
        respondedAt: ob.respondedAt ?? event.at,
      };
      return {
        ...state,
        items: withItemLastActivity(state.items, ob.itemId, event.at, event.type),
        obligations: updateObligationsStructural(state.obligations, ob, nextOb, event.at),
      };
    }

    case 'obligation.disputed': {
      const ob = getRequiredObligation(state, event.payload.obligationId, event.type);
      const { claimedAt: _removedClaimedAt, claimSource: _removedClaimSource, ...rest } = ob;
      const nextOb: Obligation = {
        ...rest,
        rev: ob.rev + 1,
        status: 'open',
      };
      return {
        ...state,
        items: withItemLastActivity(state.items, ob.itemId, event.at, event.type),
        obligations: updateObligationsStructural(state.obligations, ob, nextOb, event.at),
      };
    }

    case 'obligation.delegated': {
      const ob = getRequiredObligation(state, event.payload.obligationId, event.type);
      const nextOb: Obligation = {
        ...ob,
        rev: ob.rev + 1,
        debtor: event.payload.to,
        respondedAt: ob.respondedAt ?? event.at,
      };
      return {
        ...state,
        items: withItemLastActivity(state.items, ob.itemId, event.at, event.type),
        obligations: updateObligationsStructural(state.obligations, ob, nextOb, event.at),
      };
    }

    case 'obligation.assigned': {
      const ob = getRequiredObligation(state, event.payload.obligationId, event.type);
      const nextOb: Obligation = {
        ...ob,
        rev: ob.rev + 1,
        creditor: event.payload.to,
      };
      return {
        ...state,
        items: withItemLastActivity(state.items, ob.itemId, event.at, event.type),
        obligations: updateObligationsStructural(state.obligations, ob, nextOb, event.at),
      };
    }

    case 'obligation.responseOverdue': {
      const ob = getRequiredObligation(state, event.payload.obligationId, event.type);
      return {
        ...state,
        items: withItemLastActivity(state.items, ob.itemId, event.at, event.type),
        obligations: updateObligationsMetadataOnly(state.obligations, {
          ...ob,
          rev: ob.rev + 1,
          responseOverdue: true,
        }),
      };
    }

    case 'obligation.dunned': {
      const ob = getRequiredObligation(state, event.payload.obligationId, event.type);
      return {
        ...state,
        items: withItemLastActivity(state.items, ob.itemId, event.at, event.type),
        obligations: updateObligationsMetadataOnly(state.obligations, {
          ...ob,
          rev: ob.rev + 1,
          dunnedSteps: Math.max(ob.dunnedSteps, event.payload.step + 1),
          lastDunnedAt: event.at,
        }),
      };
    }

    case 'obligation.closed': {
      const ob = getRequiredObligation(state, event.payload.obligationId, event.type);
      const outcome = event.payload.outcome;
      const isVerified = outcome.kind === 'verified';
      const nextOb: Obligation = {
        ...ob,
        rev: ob.rev + 1,
        status: 'closed',
        outcome,
        ...(isVerified && ob.respondedAt === undefined ? { respondedAt: event.at } : {}),
      };
      return {
        ...state,
        items: withItemLastActivity(state.items, ob.itemId, event.at, event.type),
        obligations: updateObligationsStructural(state.obligations, ob, nextOb, event.at),
      };
    }

    case 'grant.issued': {
      const p = event.payload;
      const nextGrant: Grant = {
        id: p.grantId,
        rev: 1,
        kind: p.kind,
        effect: p.effect,
        scope: {
          tags: [...p.scope.tags],
          ...(p.scope.resource !== undefined ? { resource: p.scope.resource } : {}),
          ...(p.scope.actor !== undefined ? { actor: [...p.scope.actor] } : {}),
          ...(p.scope.requester !== undefined ? { requester: [...p.scope.requester] } : {}),
          ...(p.scope.itemId !== undefined ? { itemId: p.scope.itemId } : {}),
        },
        grantedBy: p.grantedBy,
        origin: p.origin,
        revoked: false,
        ...(p.validFrom !== undefined ? { validFrom: p.validFrom } : {}),
        ...(p.validUntil !== undefined ? { validUntil: p.validUntil } : {}),
        ...(p.usesLeft !== undefined ? { usesLeft: p.usesLeft } : {}),
      };
      return {
        ...state,
        grants: setById(state.grants, nextGrant.id, nextGrant),
      };
    }

    case 'grant.revoked': {
      const grant = getById(state.grants, event.payload.grantId);
      if (grant === undefined) {
        throw new Error(`Cannot evolve ${event.type}: missing grant '${event.payload.grantId}'`);
      }
      return {
        ...state,
        grants: setById(state.grants, grant.id, {
          ...grant,
          rev: grant.rev + 1,
          revoked: true,
        }),
      };
    }

    case 'grant.used': {
      const grant = getById(state.grants, event.payload.grantId);
      if (grant === undefined) {
        throw new Error(`Cannot evolve ${event.type}: missing grant '${event.payload.grantId}'`);
      }
      return {
        ...state,
        grants: setById(state.grants, grant.id, {
          ...grant,
          rev: grant.rev + 1,
          usesLeft: event.payload.usesLeft,
        }),
      };
    }

    case 'intent.judged': {
      return state;
    }

    case 'signal.recorded': {
      const s = event.payload.skeleton;
      return {
        ...state,
        signals: setById(state.signals, s.signalId, {
          rev: 1,
          redacted: false,
          sentAt: s.sentAt,
          bodyHash: s.bodyHash,
          source: s.source,
          sourceId: s.sourceId,
          channel: s.channel,
          sender: s.sender,
          contentType: s.contentType,
          ...(s.attachments !== undefined ? { attachments: s.attachments } : {}),
        }),
      };
    }

    case 'signal.revised': {
      const p = event.payload;
      const sig = getById(state.signals, p.signalId);
      if (sig === undefined) {
        throw new Error(`Cannot evolve ${event.type}: missing signal '${p.signalId}'`);
      }
      return {
        ...state,
        signals: setById(state.signals, p.signalId, {
          ...sig,
          rev: sig.rev + 1,
          bodyHash: p.bodyHash,
        }),
      };
    }

    case 'signal.redacted': {
      const p = event.payload;
      const sig = getById(state.signals, p.signalId);
      if (sig === undefined) {
        throw new Error(`Cannot evolve ${event.type}: missing signal '${p.signalId}'`);
      }
      return {
        ...state,
        signals: setById(state.signals, p.signalId, {
          ...sig,
          redacted: true,
        }),
      };
    }

    case 'signal.bodiesExpired': {
      return {
        ...state,
        bodiesExpiredBefore: event.payload.before,
      };
    }

    case 'signal.triaged': {
      const p = event.payload;
      const sig = getById(state.signals, p.signalId);
      if (sig === undefined) {
        throw new Error(`Cannot evolve ${event.type}: missing signal '${p.signalId}'`);
      }
      return {
        ...state,
        signals: setById(state.signals, p.signalId, {
          ...sig,
          triagedAtRev: p.signalRev,
        }),
      };
    }

    case 'delivery.planned': {
      const p = event.payload;
      const nextDel: Delivery = {
        id: p.deliveryId,
        rev: 1,
        targetParty: p.targetParty,
        ...(p.itemId !== undefined ? { itemId: p.itemId } : {}),
        obligationIds: [...p.obligationIds],
        signalIds: [...p.signalIds],
        priority: p.priority,
        receiptRequired: p.receiptRequired,
        status: 'queued',
        attempt: 0,
        createdAt: event.at,
        updatedAt: event.at,
      };
      return {
        ...state,
        deliveries: setById(state.deliveries, nextDel.id, nextDel),
      };
    }

    case 'delivery.dispatched': {
      const p = event.payload;
      const d = getRequiredDelivery(state, p.deliveryId, event.type);
      const nextDel: Delivery = {
        ...d,
        rev: d.rev + 1,
        status: 'dispatched',
        attempt: p.attempt,
        payloadHash: p.payloadHash,
        payloadBytes: p.payloadBytes,
        mode: p.mode,
        ...(p.hostSessionRef !== undefined ? { hostSessionRef: p.hostSessionRef } : {}),
        updatedAt: event.at,
      };
      return {
        ...state,
        deliveries: setById(state.deliveries, d.id, nextDel),
      };
    }

    case 'delivery.started': {
      const p = event.payload;
      const d = getRequiredDelivery(state, p.deliveryId, event.type);
      const nextDel: Delivery = {
        ...d,
        rev: d.rev + 1,
        status: 'started',
        hostSessionRef: p.hostSessionRef,
        ...(p.hostTurnRef !== undefined ? { hostTurnRef: p.hostTurnRef } : {}),
        ...(p.rulesAckVersion !== undefined ? { rulesAckVersion: p.rulesAckVersion } : {}),
        updatedAt: event.at,
      };
      return {
        ...state,
        deliveries: setById(state.deliveries, d.id, nextDel),
      };
    }

    case 'delivery.verified': {
      const p = event.payload;
      const d = getRequiredDelivery(state, p.deliveryId, event.type);
      if (p.result === 'absent') {
        const {
          mode: _m,
          payloadHash: _ph,
          payloadBytes: _pb,
          hostSessionRef: _hs,
          hostTurnRef: _ht,
          ...rest
        } = d;
        return {
          ...state,
          deliveries: setById(state.deliveries, d.id, {
            ...rest,
            rev: d.rev + 1,
            status: 'queued',
            ...(p.revertAttempt === true && d.attempt > 0 ? { attempt: d.attempt - 1 } : {}),
            updatedAt: event.at,
          }),
        };
      }
      return {
        ...state,
        deliveries: setById(state.deliveries, d.id, {
          ...d,
          rev: d.rev + 1,
          ...(p.hostSessionRef !== undefined ? { hostSessionRef: p.hostSessionRef } : {}),
          updatedAt: event.at,
        }),
      };
    }

    case 'delivery.reported': {
      const p = event.payload;
      const d = getRequiredDelivery(state, p.deliveryId, event.type);
      return {
        ...state,
        deliveries: setById(state.deliveries, d.id, {
          ...d,
          rev: d.rev + 1,
          receipt: {
            outcome: p.outcome,
            obligationIds: [...p.obligationIds],
            signalIds: [...p.signalIds],
            noteHash: p.noteHash,
            reportedAt: event.at,
          },
          updatedAt: event.at,
        }),
      };
    }

    case 'delivery.rulesAckUpdated': {
      const p = event.payload;
      const d = getRequiredDelivery(state, p.deliveryId, event.type);
      if (p.state === 'read') {
        if (p.rulesAckVersion === undefined) {
          throw new Error(`Cannot evolve ${event.type}: missing rulesAckVersion for read`);
        }
        return {
          ...state,
          deliveries: setById(state.deliveries, d.id, {
            ...d,
            rev: d.rev + 1,
            rulesAckVersion: p.rulesAckVersion,
            updatedAt: event.at,
          }),
        };
      }
      const targetSessionRef = p.hostSessionRef ?? d.hostSessionRef;
      const updates: Array<readonly [string, Delivery]> = [];
      for (const existing of valuesOf(state.deliveries)) {
        const isTarget = existing.id === d.id;
        const matchesSession =
          targetSessionRef !== undefined && existing.hostSessionRef === targetSessionRef;
        if (isTarget || (matchesSession && existing.rulesAckVersion !== undefined)) {
          const { rulesAckVersion: _cleared, ...rest } = existing;
          updates.push([
            existing.id,
            {
              ...rest,
              rev: isTarget ? existing.rev + 1 : existing.rev,
              updatedAt: isTarget ? event.at : existing.updatedAt,
            },
          ]);
        }
      }
      return {
        ...state,
        deliveries: setManyById(state.deliveries, updates),
      };
    }

    case 'delivery.finished': {
      const p = event.payload;
      const d = getRequiredDelivery(state, p.deliveryId, event.type);
      return {
        ...state,
        deliveries: setById(state.deliveries, d.id, {
          ...d,
          rev: d.rev + 1,
          status: 'finished',
          finishKind: p.finishKind,
          updatedAt: event.at,
        }),
      };
    }

    case 'delivery.failed': {
      const p = event.payload;
      const d = getRequiredDelivery(state, p.deliveryId, event.type);
      return {
        ...state,
        deliveries: setById(state.deliveries, d.id, {
          ...d,
          rev: d.rev + 1,
          status: 'failed',
          failCode: p.failCode,
          updatedAt: event.at,
        }),
      };
    }

    case 'delivery.cancelled': {
      const p = event.payload;
      const d = getRequiredDelivery(state, p.deliveryId, event.type);
      return {
        ...state,
        deliveries: setById(state.deliveries, d.id, {
          ...d,
          rev: d.rev + 1,
          status: 'cancelled',
          cancelReason: p.reasonCode,
          updatedAt: event.at,
        }),
      };
    }

    case 'intent.attested': {
      return state;
    }

    case 'session.bound': {
      const p = event.payload;
      const prev = getById(state.sessions, p.hostSessionRef);
      const next: SessionBinding = {
        hostSessionRef: p.hostSessionRef,
        partyId: p.partyId,
        hostKind: p.hostKind,
        lifecycle: p.lifecycle,
        status: 'open',
        ...(p.model !== undefined ? { model: p.model } : {}),
        ...(p.reminder !== undefined ? { reminder: p.reminder } : {}),
        boundAt: prev?.boundAt ?? event.at,
        rev: (prev?.rev ?? 0) + 1,
      };
      return {
        ...state,
        sessions: setById(state.sessions, p.hostSessionRef, next),
      };
    }

    case 'session.closed': {
      const p = event.payload;
      const prev = getById(state.sessions, p.hostSessionRef);
      if (prev === undefined) {
        throw new Error(`Cannot evolve ${event.type}: missing session '${p.hostSessionRef}'`);
      }
      const next: SessionBinding = {
        ...prev,
        status: 'closed',
        closedAt: event.at,
        ...(p.reason !== undefined ? { closeReason: p.reason } : {}),
        rev: prev.rev + 1,
      };
      return {
        ...state,
        sessions: setById(state.sessions, p.hostSessionRef, next),
      };
    }

    default:
      return assertNever(event);
  }
}
