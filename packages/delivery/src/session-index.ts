import {
  listDeliveries,
  listItems,
  listSessions,
  type Delivery,
  type DeliveryId,
  type DeliveryStatus,
  type Event,
  type HostKind,
  type ItemId,
  type PartyId,
  type SessionLifecycle,
  type SessionRole,
  type State,
} from '@sheepdog/kernel';

export interface IndexedDeliveryEntry {
  readonly deliveryId: DeliveryId;
  readonly targetParty: PartyId;
  readonly itemId?: ItemId;
  readonly status: DeliveryStatus;
  readonly hostSessionRef?: string;
  readonly hostTurnRef?: string;
  readonly receiptRequired: boolean;
  readonly hasReceipt: boolean;
  readonly rulesAckVersion?: string;
  readonly updatedAt: number;
}

export interface SessionBindingEntry {
  readonly hostSessionRef: string;
  readonly ownerParty: PartyId;
  readonly hostKind?: HostKind;
  readonly lifecycle?: SessionLifecycle;
  readonly closed?: boolean;
  readonly model?: string;
  readonly reminder?: string;
  readonly activeDeliveryId?: DeliveryId;
  readonly activeTurnRef?: string;
  readonly latestDeliveryId?: DeliveryId;
  readonly latestItemId?: ItemId;
  readonly latestRulesAckDeliveryId?: DeliveryId;
  readonly latestRulesAckVersion?: string;
  readonly updatedAt: number;
}

export interface SessionIndex {
  readonly bySession: ReadonlyMap<string, SessionBindingEntry>;
  readonly byDelivery: ReadonlyMap<DeliveryId, IndexedDeliveryEntry>;
  readonly stoppedItems: ReadonlySet<ItemId>;
}

export function createEmptySessionIndex(): SessionIndex {
  return {
    bySession: new Map(),
    byDelivery: new Map(),
    stoppedItems: new Set(),
  };
}

function isInFlightStatus(status: DeliveryStatus): boolean {
  return status === 'dispatched' || status === 'started';
}

function upsertSessionForDelivery(
  sessions: Map<string, SessionBindingEntry>,
  entry: IndexedDeliveryEntry,
): void {
  const sessionRef = entry.hostSessionRef;
  if (sessionRef === undefined) {
    return;
  }
  const prev = sessions.get(sessionRef);
  const isActive = isInFlightStatus(entry.status);
  const nextActiveDeliveryId = isActive
    ? entry.deliveryId
    : prev?.activeDeliveryId === entry.deliveryId
      ? undefined
      : prev?.activeDeliveryId;
  const nextActiveTurnRef = isActive
    ? entry.hostTurnRef
    : prev?.activeDeliveryId === entry.deliveryId
      ? undefined
      : prev?.activeTurnRef;

  const nextRulesAckDeliveryId =
    entry.rulesAckVersion !== undefined ? entry.deliveryId : prev?.latestRulesAckDeliveryId;
  const nextRulesAckVersion =
    entry.rulesAckVersion !== undefined ? entry.rulesAckVersion : prev?.latestRulesAckVersion;

  sessions.set(sessionRef, {
    hostSessionRef: sessionRef,
    ownerParty: prev?.ownerParty ?? entry.targetParty,
    ...(prev?.hostKind !== undefined ? { hostKind: prev.hostKind } : {}),
    ...(prev?.lifecycle !== undefined ? { lifecycle: prev.lifecycle } : {}),
    ...(prev?.closed !== undefined ? { closed: prev.closed } : {}),
    ...(prev?.model !== undefined ? { model: prev.model } : {}),
    ...(prev?.reminder !== undefined ? { reminder: prev.reminder } : {}),
    ...(nextActiveDeliveryId !== undefined ? { activeDeliveryId: nextActiveDeliveryId } : {}),
    ...(nextActiveTurnRef !== undefined ? { activeTurnRef: nextActiveTurnRef } : {}),
    latestDeliveryId: entry.deliveryId,
    ...(entry.itemId !== undefined
      ? { latestItemId: entry.itemId }
      : prev?.latestItemId !== undefined
        ? { latestItemId: prev.latestItemId }
        : {}),
    ...(nextRulesAckDeliveryId !== undefined
      ? { latestRulesAckDeliveryId: nextRulesAckDeliveryId }
      : {}),
    ...(nextRulesAckVersion !== undefined ? { latestRulesAckVersion: nextRulesAckVersion } : {}),
    updatedAt: entry.updatedAt,
  });
}

/**
 * Pure fold over kernel events maintaining `SessionIndex` with zero side tables.
 */
export function evolveSessionIndex(index: SessionIndex, event: Event): SessionIndex {
  switch (event.type) {
    case 'item.stopped': {
      const stoppedItems = new Set(index.stoppedItems);
      stoppedItems.add(event.payload.itemId);
      return { ...index, stoppedItems };
    }

    case 'item.resumed': {
      const stoppedItems = new Set(index.stoppedItems);
      stoppedItems.delete(event.payload.itemId);
      return { ...index, stoppedItems };
    }

    case 'delivery.planned': {
      const p = event.payload;
      const byDelivery = new Map(index.byDelivery);
      byDelivery.set(p.deliveryId, {
        deliveryId: p.deliveryId,
        targetParty: p.targetParty,
        ...(p.itemId !== undefined ? { itemId: p.itemId } : {}),
        status: 'queued',
        receiptRequired: p.receiptRequired,
        hasReceipt: false,
        updatedAt: event.at,
      });
      return { ...index, byDelivery };
    }

    case 'delivery.dispatched': {
      const p = event.payload;
      const prev = index.byDelivery.get(p.deliveryId);
      if (prev === undefined) {
        return index;
      }
      const next: IndexedDeliveryEntry = {
        ...prev,
        status: 'dispatched',
        ...(p.hostSessionRef !== undefined ? { hostSessionRef: p.hostSessionRef } : {}),
        updatedAt: event.at,
      };
      const byDelivery = new Map(index.byDelivery);
      byDelivery.set(p.deliveryId, next);
      const bySession = new Map(index.bySession);
      upsertSessionForDelivery(bySession, next);
      return { ...index, byDelivery, bySession };
    }

    case 'delivery.started': {
      const p = event.payload;
      const prev = index.byDelivery.get(p.deliveryId);
      if (prev === undefined) {
        return index;
      }
      const next: IndexedDeliveryEntry = {
        ...prev,
        status: 'started',
        hostSessionRef: p.hostSessionRef,
        ...(p.hostTurnRef !== undefined ? { hostTurnRef: p.hostTurnRef } : {}),
        ...(p.rulesAckVersion !== undefined ? { rulesAckVersion: p.rulesAckVersion } : {}),
        updatedAt: event.at,
      };
      const byDelivery = new Map(index.byDelivery);
      byDelivery.set(p.deliveryId, next);
      const bySession = new Map(index.bySession);
      upsertSessionForDelivery(bySession, next);
      return { ...index, byDelivery, bySession };
    }

    case 'delivery.verified': {
      const p = event.payload;
      const prev = index.byDelivery.get(p.deliveryId);
      if (prev === undefined) {
        return index;
      }
      const byDelivery = new Map(index.byDelivery);
      const bySession = new Map(index.bySession);
      if (p.result === 'absent') {
        const prevSessionRef = prev.hostSessionRef;
        const { hostSessionRef: _hs, hostTurnRef: _ht, ...rest } = prev;
        const next: IndexedDeliveryEntry = {
          ...rest,
          status: 'queued',
          updatedAt: event.at,
        };
        byDelivery.set(p.deliveryId, next);
        if (prevSessionRef !== undefined) {
          const sb = bySession.get(prevSessionRef);
          if (sb !== undefined && sb.activeDeliveryId === p.deliveryId) {
            const { activeDeliveryId: _ad, activeTurnRef: _at, ...sbRest } = sb;
            bySession.set(prevSessionRef, { ...sbRest, updatedAt: event.at });
          }
        }
        return { ...index, byDelivery, bySession };
      }
      const next: IndexedDeliveryEntry = {
        ...prev,
        ...(p.hostSessionRef !== undefined ? { hostSessionRef: p.hostSessionRef } : {}),
        updatedAt: event.at,
      };
      byDelivery.set(p.deliveryId, next);
      upsertSessionForDelivery(bySession, next);
      return { ...index, byDelivery, bySession };
    }

    case 'delivery.reported': {
      const p = event.payload;
      const prev = index.byDelivery.get(p.deliveryId);
      if (prev === undefined) {
        return index;
      }
      const byDelivery = new Map(index.byDelivery);
      byDelivery.set(p.deliveryId, {
        ...prev,
        hasReceipt: true,
        updatedAt: event.at,
      });
      return { ...index, byDelivery };
    }

    case 'delivery.rulesAckUpdated': {
      const p = event.payload;
      const prev = index.byDelivery.get(p.deliveryId);
      if (prev === undefined) {
        return index;
      }
      const byDelivery = new Map(index.byDelivery);
      const bySession = new Map(index.bySession);
      if (p.state === 'read' && p.rulesAckVersion !== undefined) {
        const next: IndexedDeliveryEntry = {
          ...prev,
          rulesAckVersion: p.rulesAckVersion,
          updatedAt: event.at,
        };
        byDelivery.set(p.deliveryId, next);
        upsertSessionForDelivery(bySession, next);
        return { ...index, byDelivery, bySession };
      }
      const targetSessionRef = p.hostSessionRef ?? prev.hostSessionRef;
      for (const [did, entry] of byDelivery.entries()) {
        if (
          did === p.deliveryId ||
          (targetSessionRef !== undefined && entry.hostSessionRef === targetSessionRef)
        ) {
          const { rulesAckVersion: _r, ...rest } = entry;
          byDelivery.set(did, {
            ...rest,
            updatedAt: did === p.deliveryId ? event.at : entry.updatedAt,
          });
        }
      }
      if (targetSessionRef !== undefined) {
        const sb = bySession.get(targetSessionRef);
        if (sb !== undefined) {
          const { latestRulesAckDeliveryId: _ld, latestRulesAckVersion: _lv, ...sbRest } = sb;
          bySession.set(targetSessionRef, { ...sbRest, updatedAt: event.at });
        }
      }
      return { ...index, byDelivery, bySession };
    }

    case 'delivery.finished':
    case 'delivery.failed':
    case 'delivery.cancelled': {
      const p = event.payload;
      const prev = index.byDelivery.get(p.deliveryId);
      if (prev === undefined) {
        return index;
      }
      const status: DeliveryStatus =
        event.type === 'delivery.finished'
          ? 'finished'
          : event.type === 'delivery.failed'
            ? 'failed'
            : 'cancelled';
      const next: IndexedDeliveryEntry = {
        ...prev,
        status,
        updatedAt: event.at,
      };
      const byDelivery = new Map(index.byDelivery);
      byDelivery.set(p.deliveryId, next);
      const bySession = new Map(index.bySession);
      upsertSessionForDelivery(bySession, next);
      return { ...index, byDelivery, bySession };
    }

    case 'session.bound': {
      const p = event.payload;
      const bySession = new Map(index.bySession);
      const prev = bySession.get(p.hostSessionRef);
      bySession.set(p.hostSessionRef, {
        ...(prev !== undefined ? prev : {}),
        hostSessionRef: p.hostSessionRef,
        ownerParty: prev?.ownerParty ?? p.partyId,
        hostKind: p.hostKind,
        lifecycle: p.lifecycle,
        closed: false,
        ...(p.model !== undefined ? { model: p.model } : {}),
        ...(p.reminder !== undefined ? { reminder: p.reminder } : {}),
        updatedAt: event.at,
      });
      return { ...index, bySession };
    }

    case 'session.closed': {
      const p = event.payload;
      const prev = index.bySession.get(p.hostSessionRef);
      if (prev === undefined) {
        return index;
      }
      const bySession = new Map(index.bySession);
      bySession.set(p.hostSessionRef, {
        ...prev,
        closed: true,
        updatedAt: event.at,
      });
      return { ...index, bySession };
    }

    default:
      return index;
  }
}

export function rebuildSessionIndexFromEvents(events: readonly Event[]): SessionIndex {
  let idx = createEmptySessionIndex();
  for (const ev of events) {
    idx = evolveSessionIndex(idx, ev);
  }
  return idx;
}

/**
 * Rebuilds `SessionIndex` deterministically from a current kernel `State` (e.g., on daemon startup
 * after loading from snapshot + tail replay).
 */
export function rebuildSessionIndexFromState(state: State): SessionIndex {
  const stoppedItems = new Set<ItemId>();
  for (const item of listItems(state)) {
    if (item.stop !== undefined) {
      stoppedItems.add(item.id);
    }
  }

  const deliveries: Delivery[] = listDeliveries(state).sort((a, b) =>
    a.updatedAt !== b.updatedAt
      ? a.updatedAt - b.updatedAt
      : a.id < b.id
        ? -1
        : a.id > b.id
          ? 1
          : 0,
  );

  const byDelivery = new Map<DeliveryId, IndexedDeliveryEntry>();
  const bySession = new Map<string, SessionBindingEntry>();

  for (const s of listSessions(state)) {
    bySession.set(s.hostSessionRef, {
      hostSessionRef: s.hostSessionRef,
      ownerParty: s.partyId,
      hostKind: s.hostKind,
      lifecycle: s.lifecycle,
      closed: s.status === 'closed',
      ...(s.model !== undefined ? { model: s.model } : {}),
      ...(s.reminder !== undefined ? { reminder: s.reminder } : {}),
      updatedAt: s.closedAt ?? s.boundAt,
    });
  }

  for (const d of deliveries) {
    const entry: IndexedDeliveryEntry = {
      deliveryId: d.id,
      targetParty: d.targetParty,
      ...(d.itemId !== undefined ? { itemId: d.itemId } : {}),
      status: d.status,
      ...(d.hostSessionRef !== undefined ? { hostSessionRef: d.hostSessionRef } : {}),
      ...(d.hostTurnRef !== undefined ? { hostTurnRef: d.hostTurnRef } : {}),
      receiptRequired: d.receiptRequired,
      hasReceipt: d.receipt !== undefined,
      ...(d.rulesAckVersion !== undefined ? { rulesAckVersion: d.rulesAckVersion } : {}),
      updatedAt: d.updatedAt,
    };
    byDelivery.set(d.id, entry);
    upsertSessionForDelivery(bySession, entry);
  }

  return { bySession, byDelivery, stoppedItems };
}

export interface ResolvedCallerContext {
  readonly sessionRole: SessionRole | 'unbound';
  readonly delivery?: IndexedDeliveryEntry;
  readonly itemId?: ItemId;
  readonly stopped: boolean;
}

/**
 * Resolves a caller's `(partyId, sessionId?, deliveryId?)` against `SessionIndex`:
 * - If `sessionId` matches a known session owned by `partyId`, returns `'main'` with its active/latest delivery.
 * - If `sessionId` is supplied, does NOT match any bound session (or belongs to another party), and `deliveryId`
 *   points to a delivery bound to a different session (or caller has managed markers with unknown session),
 *   classifies caller strictly as `'lamb'` (subagent).
 * - If neither `sessionId` nor `deliveryId` is supplied, returns `'unbound'`.
 */
export function resolveCallerSessionContext(
  index: SessionIndex,
  partyId: PartyId,
  sessionId?: string,
  deliveryId?: DeliveryId,
): ResolvedCallerContext {
  const deliveryById = deliveryId !== undefined ? index.byDelivery.get(deliveryId) : undefined;
  const validDeliveryById =
    deliveryById !== undefined && deliveryById.targetParty === partyId ? deliveryById : undefined;

  if (sessionId !== undefined) {
    const bound = index.bySession.get(sessionId);
    if (bound !== undefined && bound.ownerParty === partyId) {
      const activeId = bound.activeDeliveryId ?? bound.latestDeliveryId;
      const boundDelivery =
        validDeliveryById !== undefined && validDeliveryById.hostSessionRef === sessionId
          ? validDeliveryById
          : activeId !== undefined
            ? index.byDelivery.get(activeId)
            : undefined;
      const itemId = boundDelivery?.itemId ?? bound.latestItemId;
      const stopped =
        (itemId !== undefined && index.stoppedItems.has(itemId)) ||
        boundDelivery?.status === 'cancelled';
      return {
        sessionRole: 'main',
        ...(boundDelivery !== undefined ? { delivery: boundDelivery } : {}),
        ...(itemId !== undefined ? { itemId } : {}),
        stopped,
      };
    }

    // SessionId is NOT yet bound:
    // Case 1: Delivery was dispatched without a pre-known sessionId (`sessionRefBeforeSend: false`)
    // and this is the first hook contact from that delivery's brand-new session.
    if (
      validDeliveryById !== undefined &&
      validDeliveryById.status === 'dispatched' &&
      validDeliveryById.hostSessionRef === undefined
    ) {
      const itemId = validDeliveryById.itemId;
      const stopped = itemId !== undefined && index.stoppedItems.has(itemId);
      return {
        sessionRole: 'main',
        delivery: validDeliveryById,
        ...(itemId !== undefined ? { itemId } : {}),
        stopped,
      };
    }

    // Case 2: Managed caller with unknown/foreign sessionId -> treat strictly as subagent ('lamb')!
    const itemId = validDeliveryById?.itemId;
    const stopped =
      (itemId !== undefined && index.stoppedItems.has(itemId)) ||
      validDeliveryById?.status === 'cancelled';
    return {
      sessionRole: 'lamb',
      ...(validDeliveryById !== undefined ? { delivery: validDeliveryById } : {}),
      ...(itemId !== undefined ? { itemId } : {}),
      stopped,
    };
  }

  if (validDeliveryById !== undefined) {
    const itemId = validDeliveryById.itemId;
    const stopped =
      (itemId !== undefined && index.stoppedItems.has(itemId)) ||
      validDeliveryById.status === 'cancelled';
    return {
      sessionRole: 'main',
      delivery: validDeliveryById,
      ...(itemId !== undefined ? { itemId } : {}),
      stopped,
    };
  }

  return {
    sessionRole: 'unbound',
    stopped: false,
  };
}

export function findInheritableRulesAckDelivery(
  index: SessionIndex,
  partyId: PartyId,
  hostSessionRef: string,
  currentPolicyVersion: string,
): DeliveryId | undefined {
  const bound = index.bySession.get(hostSessionRef);
  if (
    bound !== undefined &&
    bound.ownerParty === partyId &&
    bound.latestRulesAckVersion === currentPolicyVersion &&
    bound.latestRulesAckDeliveryId !== undefined
  ) {
    return bound.latestRulesAckDeliveryId;
  }
  return undefined;
}
