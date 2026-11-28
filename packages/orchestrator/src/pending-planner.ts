import { createHash } from 'node:crypto';
import type { SessionBindingEntry, SessionIndex } from '@sheepdog/delivery';
import {
  getSignal,
  listDeliveries,
  listItems,
  listObligations,
  type DeliveryId,
  type ItemId,
  type ObligationId,
  type PartyId,
  type SignalId,
  type State,
} from '@sheepdog/kernel';
import type { CompiledProfile } from '@sheepdog/profile';

export interface PendingLedgerDeliveryPlan {
  readonly deliveryId: DeliveryId;
  readonly itemId: ItemId;
  readonly itemTitle: string;
  readonly targetParty: PartyId;
  readonly signalIds: readonly SignalId[];
  readonly obligationIds: readonly ObligationId[];
  readonly priority: 'normal' | 'owner_urgent';
  readonly receiptRequired: boolean;
}

function compareIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Deterministic delivery ID computed strictly from `(itemId, sortedSignalIds)` so crash-restart
 * NEVER creates duplicate deliveries for the same pending signal batch (I-007-8).
 */
export function makeDeterministicDeliveryId(
  itemId: ItemId,
  signalIds: readonly SignalId[],
): DeliveryId {
  const sorted = [...signalIds].sort(compareIds);
  const digest = createHash('sha256')
    .update(`${itemId}\0${sorted.join('\0')}`)
    .digest('hex')
    .slice(0, 12);
  return `del:${itemId}:${digest}`;
}

function isSignalFromOwner(
  state: State,
  signalId: SignalId,
  profile: CompiledProfile,
): boolean {
  const sig = getSignal(state, signalId);
  if (sig?.sender === undefined || sig.source === undefined) {
    return false;
  }
  const ownerPartyId = profile.data.persona.ownerPartyId;
  if (sig.source === 'web' && sig.sender.ref === ownerPartyId) {
    return true;
  }
  const party = profile.partyBySenderKey.get(`${sig.source}\0${sig.sender.ref}`);
  return party?.id === ownerPartyId;
}

/**
 * Pure ledger-folded pending delivery computation (Spec 007 I-007-8):
 * For every open, non-stopped Item, finds attached signals not yet covered by any non-cancelled
 * Delivery for `item.responsible`. Orders `owner_urgent` batches strictly ahead of `normal` (`U-034`).
 */
export function computePendingDeliveriesFromLedger(
  state: State,
  profile: CompiledProfile,
): readonly PendingLedgerDeliveryPlan[] {
  const coveredSignalsByPartyItem = new Map<string, Set<SignalId>>();
  for (const d of listDeliveries(state)) {
    if (d.status === 'cancelled' || d.itemId === undefined) {
      continue;
    }
    const key = `${d.targetParty}\0${d.itemId}`;
    let set = coveredSignalsByPartyItem.get(key);
    if (set === undefined) {
      set = new Set<SignalId>();
      coveredSignalsByPartyItem.set(key, set);
    }
    for (const sigId of d.signalIds) {
      set.add(sigId);
    }
  }

  const openObligationsByItem = new Map<ItemId, ObligationId[]>();
  for (const ob of listObligations(state)) {
    if (ob.status === 'closed') continue;
    const list = openObligationsByItem.get(ob.itemId) ?? [];
    list.push(ob.id);
    openObligationsByItem.set(ob.itemId, list);
  }

  const plans: PendingLedgerDeliveryPlan[] = [];
  for (const item of listItems(state)) {
    if (item.status !== 'open' || item.stop !== undefined) {
      continue;
    }
    const covered = coveredSignalsByPartyItem.get(`${item.responsible}\0${item.id}`);
    const uncovered = item.signals.filter(
      (sigId) => getSignal(state, sigId) !== undefined && !(covered?.has(sigId) === true),
    );
    if (uncovered.length === 0) {
      continue;
    }
    const sortedSignals = [...uncovered].sort(compareIds);
    const hasOwnerSignal = sortedSignals.some((sigId) => isSignalFromOwner(state, sigId, profile));
    const obIds = [...(openObligationsByItem.get(item.id) ?? [])].sort(compareIds);
    plans.push({
      deliveryId: makeDeterministicDeliveryId(item.id, sortedSignals),
      itemId: item.id,
      itemTitle: item.title,
      targetParty: item.responsible,
      signalIds: sortedSignals,
      obligationIds: obIds,
      priority: hasOwnerSignal ? 'owner_urgent' : 'normal',
      receiptRequired: true,
    });
  }

  plans.sort((a, b) => {
    if (a.priority !== b.priority) {
      return a.priority === 'owner_urgent' ? -1 : 1;
    }
    return compareIds(a.deliveryId, b.deliveryId);
  });
  return plans;
}

/**
 * Selects an open idle session for `partyId` supporting sheep-pen multi-session pools (`maxSessions > 1`, `U-022`).
 * Returns:
 * - `{ kind: 'reuse', session }` if an open idle session exists
 * - `{ kind: 'spawn_new' }` if open sessions for `partyId` < `maxSessions`
 * - `{ kind: 'busy', activeSessionRef }` if all slots are busy (caller may steer on `owner_urgent` or wait)
 */
export function selectSessionSlotForParty(
  sessionIndex: SessionIndex,
  partyId: PartyId,
  busySessionRefs: ReadonlySet<string>,
  maxSessions = 1,
):
  | { readonly kind: 'reuse'; readonly session: SessionBindingEntry }
  | { readonly kind: 'spawn_new' }
  | { readonly kind: 'busy'; readonly activeSessionRef: string } {
  const openSessions: SessionBindingEntry[] = [];
  for (const entry of sessionIndex.bySession.values()) {
    if (entry.ownerParty === partyId && entry.closed !== true) {
      openSessions.push(entry);
    }
  }
  openSessions.sort((a, b) => b.updatedAt - a.updatedAt);

  for (const s of openSessions) {
    const isBusy = s.activeDeliveryId !== undefined || busySessionRefs.has(s.hostSessionRef);
    if (!isBusy) {
      return { kind: 'reuse', session: s };
    }
  }
  if (openSessions.length < Math.max(1, maxSessions)) {
    return { kind: 'spawn_new' };
  }
  const primary = openSessions[0];
  if (primary !== undefined) {
    return { kind: 'busy', activeSessionRef: primary.hostSessionRef };
  }
  return { kind: 'spawn_new' };
}
