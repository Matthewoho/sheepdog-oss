import {
  checkActorExists,
  checkExpectedRev,
  checkPartyExists,
  compareIds,
  hasRole,
  ok,
  reject,
  uniqueSortedStrings,
} from './helpers.js';
import { getById, hasId, valuesOf } from './records.js';
import type {
  Command,
  Decision,
  Event,
  ItemId,
  ItemProgress,
  PolicyState,
  State,
} from './schemas.js';
import {
  getObligationHolders,
  getObligationLayer,
  getOpenObligationIdsForItem,
} from './state.js';
import { isNonTerminalDelivery } from './delivery.js';

export function itemProgress(state: State, itemId: ItemId): ItemProgress {
  const item = getById(state.items, itemId);
  if (item === undefined) {
    throw new Error(`Item '${itemId}' does not exist`);
  }

  const openObligations = getOpenObligationIdsForItem(state, itemId);
  if (item.status === 'closed') {
    return {
      phase: 'closed',
      waitingOn: [],
      openObligations,
    };
  }

  const waitingParties: string[] = [];
  for (const obId of openObligations) {
    waitingParties.push(...getObligationHolders(state, obId));
  }

  return {
    phase: openObligations.length > 0 ? 'active' : 'quiescent',
    waitingOn: uniqueSortedStrings(waitingParties),
    openObligations,
  };
}

export function handleItemOpen(
  state: State,
  cmd: Extract<Command, { type: 'item.open' }>,
): Decision {
  const p = cmd.payload;

  const actorMissing = checkActorExists(state, cmd.actor);
  if (actorMissing !== null) {
    return { ok: false, rejection: actorMissing };
  }

  if (p.responsible !== undefined) {
    const respMissing = checkPartyExists(state, p.responsible, 'responsible');
    if (respMissing !== null) {
      return { ok: false, rejection: respMissing };
    }
  }

  if (p.continues !== undefined && !hasId(state.items, p.continues)) {
    return reject('not_found', `Continued item '${p.continues}' does not exist`, {
      continues: p.continues,
    });
  }

  if (hasId(state.items, p.itemId)) {
    return reject('already_exists', `Item '${p.itemId}' already exists`, { itemId: p.itemId });
  }

  let responsible: string;
  if (p.responsible !== undefined) {
    const respParty = getById(state.parties, p.responsible);
    if (respParty !== undefined && respParty.kind === 'external') {
      return reject('invalid_state', 'External party cannot be responsible for an item', {
        responsible: p.responsible,
      });
    }
    responsible = p.responsible;
  } else {
    const triageIds = valuesOf(state.parties)
      .filter((party) => party.kind !== 'external' && party.roles.includes('triage'))
      .map((party) => party.id)
      .sort(compareIds);
    const defaultTriage = triageIds[0];
    if (defaultTriage === undefined) {
      return reject(
        'invalid_state',
        'No registered non-external triage party is available to take responsibility',
      );
    }
    responsible = defaultTriage;
  }

  return ok([
    {
      type: 'item.opened',
      v: 1,
      at: cmd.at,
      causedBy: cmd.id,
      actor: cmd.actor,
      payload: {
        itemId: p.itemId,
        title: p.title,
        responsible,
        signals: p.signals !== undefined ? [...p.signals] : [],
        ...(p.continues !== undefined ? { continues: p.continues } : {}),
      },
    },
  ]);
}

export function handleItemAttachSignal(
  state: State,
  cmd: Extract<Command, { type: 'item.attachSignal' }>,
): Decision {
  const actorMissing = checkActorExists(state, cmd.actor);
  if (actorMissing !== null) {
    return { ok: false, rejection: actorMissing };
  }

  const item = getById(state.items, cmd.payload.itemId);
  if (item === undefined) {
    return reject('not_found', `Item '${cmd.payload.itemId}' does not exist`);
  }

  const stale = checkExpectedRev(cmd.expectedRev, item.rev, `Item '${item.id}'`);
  if (stale !== null) {
    return { ok: false, rejection: stale };
  }

  if (item.signals.includes(cmd.payload.signal)) {
    return reject(
      'already_exists',
      `Signal '${cmd.payload.signal}' is already attached to item '${item.id}'`,
    );
  }

  return ok([
    {
      type: 'item.signalAttached',
      v: 1,
      at: cmd.at,
      causedBy: cmd.id,
      actor: cmd.actor,
      payload: {
        itemId: item.id,
        signal: cmd.payload.signal,
      },
    },
  ]);
}

export function handleItemHandOff(
  state: State,
  policy: PolicyState,
  cmd: Extract<Command, { type: 'item.handOff' }>,
): Decision {
  const actorMissing = checkActorExists(state, cmd.actor);
  if (actorMissing !== null) {
    return { ok: false, rejection: actorMissing };
  }

  const item = getById(state.items, cmd.payload.itemId);
  if (item === undefined) {
    return reject('not_found', `Item '${cmd.payload.itemId}' does not exist`);
  }

  const toParty = getById(state.parties, cmd.payload.to);
  if (toParty === undefined) {
    return reject('not_found', `Target party '${cmd.payload.to}' is not registered`);
  }

  const permitted =
    cmd.actor === item.responsible ||
    hasRole(state, cmd.actor, 'owner') ||
    hasRole(state, cmd.actor, 'triage');
  if (!permitted) {
    return reject(
      'forbidden',
      'Only current responsible party, owner, or triage may hand off an item',
    );
  }

  const stale = checkExpectedRev(cmd.expectedRev, item.rev, `Item '${item.id}'`);
  if (stale !== null) {
    return { ok: false, rejection: stale };
  }

  if (hasId(state.obligations, cmd.payload.ackObligationId)) {
    return reject(
      'already_exists',
      `Ack obligation '${cmd.payload.ackObligationId}' already exists`,
    );
  }

  if (item.status !== 'open') {
    return reject('invalid_state', `Cannot hand off closed item '${item.id}'`);
  }

  if (toParty.kind === 'external') {
    return reject('invalid_state', 'Cannot hand off an item to an external party');
  }

  if (cmd.payload.to === item.responsible) {
    return reject('invalid_state', 'Cannot hand off an item to its current responsible party');
  }

  return ok([
    {
      type: 'item.handedOff',
      v: 1,
      at: cmd.at,
      causedBy: cmd.id,
      actor: cmd.actor,
      payload: {
        itemId: item.id,
        from: item.responsible,
        to: cmd.payload.to,
        ackObligationId: cmd.payload.ackObligationId,
      },
    },
    {
      type: 'obligation.created',
      v: 1,
      at: cmd.at,
      causedBy: cmd.id,
      actor: cmd.actor,
      payload: {
        obligationId: cmd.payload.ackObligationId,
        itemId: item.id,
        debtor: cmd.payload.to,
        creditor: item.responsible,
        owes: 'handover_ack',
        claimWindowMs: policy.params.defaultClaimWindowMs,
        ladder: [],
      },
    },
  ]);
}

export function handleItemPin(
  state: State,
  cmd: Extract<Command, { type: 'item.pin' }>,
): Decision {
  const actorMissing = checkActorExists(state, cmd.actor);
  if (actorMissing !== null) {
    return { ok: false, rejection: actorMissing };
  }
  const item = getById(state.items, cmd.payload.itemId);
  if (item === undefined) {
    return reject('not_found', `Item '${cmd.payload.itemId}' does not exist`);
  }
  if (cmd.actor !== 'system' && cmd.actor !== item.responsible && !hasRole(state, cmd.actor, 'owner')) {
    return reject('forbidden', 'Only current responsible party, owner, or system may pin an item');
  }
  const stale = checkExpectedRev(cmd.expectedRev, item.rev, `Item '${item.id}'`);
  if (stale !== null) {
    return { ok: false, rejection: stale };
  }
  if (item.status !== 'open') {
    return reject('invalid_state', `Cannot pin closed item '${item.id}'`);
  }
  if (item.pinned) {
    return reject('invalid_state', `Item '${item.id}' is already pinned`);
  }

  return ok([
    {
      type: 'item.pinned',
      v: 1,
      at: cmd.at,
      causedBy: cmd.id,
      actor: cmd.actor,
      payload: { itemId: item.id },
    },
  ]);
}

export function handleItemUnpin(
  state: State,
  cmd: Extract<Command, { type: 'item.unpin' }>,
): Decision {
  const actorMissing = checkActorExists(state, cmd.actor);
  if (actorMissing !== null) {
    return { ok: false, rejection: actorMissing };
  }
  const item = getById(state.items, cmd.payload.itemId);
  if (item === undefined) {
    return reject('not_found', `Item '${cmd.payload.itemId}' does not exist`);
  }
  if (cmd.actor !== 'system' && cmd.actor !== item.responsible && !hasRole(state, cmd.actor, 'owner')) {
    return reject('forbidden', 'Only current responsible party, owner, or system may unpin an item');
  }
  const stale = checkExpectedRev(cmd.expectedRev, item.rev, `Item '${item.id}'`);
  if (stale !== null) {
    return { ok: false, rejection: stale };
  }
  if (item.status !== 'open') {
    return reject('invalid_state', `Cannot unpin closed item '${item.id}'`);
  }
  if (!item.pinned) {
    return reject('invalid_state', `Item '${item.id}' is not pinned`);
  }

  return ok([
    {
      type: 'item.unpinned',
      v: 1,
      at: cmd.at,
      causedBy: cmd.id,
      actor: cmd.actor,
      payload: { itemId: item.id },
    },
  ]);
}

export function handleItemClose(
  state: State,
  cmd: Extract<Command, { type: 'item.close' }>,
): Decision {
  const actorMissing = checkActorExists(state, cmd.actor);
  if (actorMissing !== null) {
    return { ok: false, rejection: actorMissing };
  }

  const item = getById(state.items, cmd.payload.itemId);
  if (item === undefined) {
    return reject('not_found', `Item '${cmd.payload.itemId}' does not exist`);
  }

  const isOwner = hasRole(state, cmd.actor, 'owner');
  if (cmd.actor !== 'system' && cmd.actor !== item.responsible && !isOwner) {
    return reject('forbidden', 'Only current responsible party, owner, or system may close an item');
  }

  if (cmd.payload.terminateOpen === true && !isOwner) {
    return reject('forbidden', 'Only an owner may close an item with terminateOpen');
  }

  const stale = checkExpectedRev(cmd.expectedRev, item.rev, `Item '${item.id}'`);
  if (stale !== null) {
    return { ok: false, rejection: stale };
  }

  if (item.status !== 'open') {
    return reject('invalid_state', `Item '${item.id}' is already closed`);
  }

  const openObligations = getOpenObligationIdsForItem(state, item.id);

  if (openObligations.length > 0 && cmd.payload.terminateOpen !== true) {
    return reject('invalid_state', `Item '${item.id}' still has open obligations`, {
      openObligations,
    });
  }

  const events: Event[] = [];
  if (openObligations.length > 0 && cmd.payload.terminateOpen === true) {
    // Spec 3.2 v2: close every non-closed obligation (including descendants) as 'terminated',
    // bottom-up so K9 holds at every intermediate event.
    const withDepth = openObligations.map((id) => ({
      id,
      depth: getObligationLayer(state, id),
    }));
    withDepth.sort((a, b) =>
      b.depth !== a.depth ? b.depth - a.depth : compareIds(a.id, b.id),
    );
    for (const { id: obId } of withDepth) {
      events.push({
        type: 'obligation.closed',
        v: 1,
        at: cmd.at,
        causedBy: cmd.id,
        actor: cmd.actor,
        payload: {
          obligationId: obId,
          outcome: { kind: 'terminated', by: cmd.actor },
        },
      });
    }
  }

  events.push({
    type: 'item.closed',
    v: 1,
    at: cmd.at,
    causedBy: cmd.id,
    actor: cmd.actor,
    payload: {
      itemId: item.id,
      kind: 'explicit',
      ...(cmd.payload.reason !== undefined ? { reason: cmd.payload.reason } : {}),
    },
  });

  return ok(events);
}

export function handleItemReopen(
  state: State,
  policy: PolicyState,
  cmd: Extract<Command, { type: 'item.reopen' }>,
): Decision {
  const actorMissing = checkActorExists(state, cmd.actor);
  if (actorMissing !== null) {
    return { ok: false, rejection: actorMissing };
  }

  const item = getById(state.items, cmd.payload.itemId);
  if (item === undefined) {
    return reject('not_found', `Item '${cmd.payload.itemId}' does not exist`);
  }

  const stale = checkExpectedRev(cmd.expectedRev, item.rev, `Item '${item.id}'`);
  if (stale !== null) {
    return { ok: false, rejection: stale };
  }

  if (item.status !== 'closed' || item.closure === undefined) {
    return reject('invalid_state', `Item '${item.id}' is not closed`);
  }

  if (cmd.at < item.closure.at) {
    return reject('invalid_state', 'Cannot reopen an item before its closure timestamp');
  }

  if (cmd.at - item.closure.at > policy.params.reopenWindowMs) {
    return reject(
      'invalid_state',
      `Reopen window of ${String(policy.params.reopenWindowMs)}ms has expired for item '${item.id}'`,
    );
  }

  return ok([
    {
      type: 'item.reopened',
      v: 1,
      at: cmd.at,
      causedBy: cmd.id,
      actor: cmd.actor,
      payload: { itemId: item.id },
    },
  ]);
}

export function handleItemStop(
  state: State,
  cmd: Extract<Command, { type: 'item.stop' }>,
): Decision {
  const actorMissing = checkActorExists(state, cmd.actor);
  if (actorMissing !== null) {
    return { ok: false, rejection: actorMissing };
  }

  const item = getById(state.items, cmd.payload.itemId);
  if (item === undefined) {
    return reject('not_found', `Item '${cmd.payload.itemId}' does not exist`);
  }

  if (cmd.actor !== 'system' && !hasRole(state, cmd.actor, 'owner')) {
    return reject('forbidden', "Only 'system' or an 'owner' may stop an item");
  }

  const stale = checkExpectedRev(cmd.expectedRev, item.rev, `Item '${item.id}'`);
  if (stale !== null) {
    return { ok: false, rejection: stale };
  }

  if (item.status !== 'open') {
    return reject('invalid_state', `Cannot stop closed item '${item.id}'`);
  }

  if (item.stop !== undefined) {
    return reject('invalid_state', `Item '${item.id}' is already stopped`);
  }

  if (
    cmd.payload.causeSignalId !== undefined &&
    !hasId(state.signals, cmd.payload.causeSignalId)
  ) {
    return reject('not_found', `Cause signal '${cmd.payload.causeSignalId}' does not exist`, {
      causeSignalId: cmd.payload.causeSignalId,
    });
  }

  const events: Event[] = [
    {
      type: 'item.stopped',
      v: 1,
      at: cmd.at,
      causedBy: cmd.id,
      actor: cmd.actor,
      payload: {
        itemId: item.id,
        reasonCode: cmd.payload.reasonCode,
        ...(cmd.payload.causeSignalId !== undefined
          ? { causeSignalId: cmd.payload.causeSignalId }
          : {}),
      },
    },
  ];

  const openDeliveries = valuesOf(state.deliveries)
    .filter((d) => d.itemId === item.id && isNonTerminalDelivery(d))
    .sort((a, b) => compareIds(a.id, b.id));

  for (const d of openDeliveries) {
    events.push({
      type: 'delivery.cancelled',
      v: 1,
      at: cmd.at,
      causedBy: cmd.id,
      actor: cmd.actor,
      payload: {
        deliveryId: d.id,
        reasonCode: 'item_stopped',
      },
    });
  }

  return ok(events);
}

export function handleItemResume(
  state: State,
  cmd: Extract<Command, { type: 'item.resume' }>,
): Decision {
  const actorMissing = checkActorExists(state, cmd.actor);
  if (actorMissing !== null) {
    return { ok: false, rejection: actorMissing };
  }

  const item = getById(state.items, cmd.payload.itemId);
  if (item === undefined) {
    return reject('not_found', `Item '${cmd.payload.itemId}' does not exist`);
  }

  if (cmd.actor !== 'system' && !hasRole(state, cmd.actor, 'owner')) {
    return reject('forbidden', "Only 'system' or an 'owner' may resume an item");
  }

  const stale = checkExpectedRev(cmd.expectedRev, item.rev, `Item '${item.id}'`);
  if (stale !== null) {
    return { ok: false, rejection: stale };
  }

  if (item.status !== 'open') {
    return reject('invalid_state', `Cannot resume closed item '${item.id}'`);
  }

  if (item.stop === undefined) {
    return reject('invalid_state', `Item '${item.id}' is not stopped`);
  }

  return ok([
    {
      type: 'item.resumed',
      v: 1,
      at: cmd.at,
      causedBy: cmd.id,
      actor: cmd.actor,
      payload: { itemId: item.id },
    },
  ]);
}
