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
import {
  MAX_DELIVERY_PAYLOAD_BYTES,
  type Command,
  type Decision,
  type Delivery,
  type Event,
  type PolicyState,
  type State,
} from './schemas.js';

export function isInFlightDelivery(delivery: Delivery): boolean {
  return delivery.status === 'dispatched' || delivery.status === 'started';
}

export function isNonTerminalDelivery(delivery: Delivery): boolean {
  return (
    delivery.status === 'queued' ||
    delivery.status === 'dispatched' ||
    delivery.status === 'started'
  );
}

function hasSessionOwnerConflict(
  state: State,
  hostSessionRef: string,
  targetParty: string,
): boolean {
  const boundSession = getById(state.sessions, hostSessionRef);
  if (boundSession !== undefined && boundSession.partyId !== targetParty) {
    return true;
  }
  for (const d of valuesOf(state.deliveries)) {
    if (d.hostSessionRef === hostSessionRef && d.targetParty !== targetParty) {
      return true;
    }
  }
  return false;
}

function findInFlightBySession(
  state: State,
  hostSessionRef: string,
  excludeDeliveryId?: string,
): Delivery[] {
  const out: Delivery[] = [];
  for (const d of valuesOf(state.deliveries)) {
    if (
      d.id !== excludeDeliveryId &&
      isInFlightDelivery(d) &&
      d.hostSessionRef === hostSessionRef
    ) {
      out.push(d);
    }
  }
  return out.sort((a, b) => compareIds(a.id, b.id));
}

function findInFlightByPartyItem(
  state: State,
  targetParty: string,
  itemId: string,
  excludeDeliveryIds?: ReadonlySet<string>,
): Delivery[] {
  const out: Delivery[] = [];
  for (const d of valuesOf(state.deliveries)) {
    if (
      (excludeDeliveryIds === undefined || !excludeDeliveryIds.has(d.id)) &&
      isInFlightDelivery(d) &&
      d.targetParty === targetParty &&
      d.itemId === itemId
    ) {
      out.push(d);
    }
  }
  return out.sort((a, b) => compareIds(a.id, b.id));
}

export function handleDeliveryPlan(
  state: State,
  cmd: Extract<Command, { type: 'delivery.plan' }>,
): Decision {
  const actorMissing = checkActorExists(state, cmd.actor);
  if (actorMissing !== null) {
    return { ok: false, rejection: actorMissing };
  }
  if (cmd.actor !== 'system') {
    return reject('forbidden', "Only 'system' may plan deliveries");
  }

  const p = cmd.payload;
  if (hasId(state.deliveries, p.deliveryId)) {
    return reject('already_exists', `Delivery '${p.deliveryId}' already exists`, {
      deliveryId: p.deliveryId,
    });
  }

  const partyMissing = checkPartyExists(state, p.targetParty, 'targetParty');
  if (partyMissing !== null) {
    return { ok: false, rejection: partyMissing };
  }
  const targetParty = getById(state.parties, p.targetParty);
  if (targetParty === undefined || targetParty.kind === 'external') {
    return reject('invalid_state', `Cannot plan delivery for external party '${p.targetParty}'`);
  }

  if (p.itemId !== undefined) {
    const item = getById(state.items, p.itemId);
    if (item === undefined) {
      return reject('not_found', `Item '${p.itemId}' does not exist`, { itemId: p.itemId });
    }
    if (item.status !== 'open') {
      return reject('invalid_state', `Cannot plan delivery for closed item '${p.itemId}'`);
    }
    if (item.stop !== undefined) {
      return reject('invalid_state', `Cannot plan delivery for stopped item '${p.itemId}'`);
    }
  }

  const obligationIds = uniqueSortedStrings(p.obligationIds ?? []);
  for (const obId of obligationIds) {
    const ob = getById(state.obligations, obId);
    if (ob === undefined) {
      return reject('not_found', `Obligation '${obId}' does not exist`, { obligationId: obId });
    }
    if (p.itemId !== undefined && ob.itemId !== p.itemId) {
      return reject(
        'invalid_state',
        `Obligation '${obId}' does not belong to item '${p.itemId}'`,
      );
    }
  }

  const signalIds = uniqueSortedStrings(p.signalIds ?? []);
  for (const sigId of signalIds) {
    if (!hasId(state.signals, sigId)) {
      return reject('not_found', `Signal '${sigId}' does not exist`, { signalId: sigId });
    }
  }

  return ok([
    {
      type: 'delivery.planned',
      v: 1,
      at: cmd.at,
      causedBy: cmd.id,
      actor: cmd.actor,
      payload: {
        deliveryId: p.deliveryId,
        targetParty: p.targetParty,
        ...(p.itemId !== undefined ? { itemId: p.itemId } : {}),
        obligationIds,
        signalIds,
        priority: p.priority,
        receiptRequired: p.receiptRequired,
      },
    },
  ]);
}

export function handleDeliveryDispatch(
  state: State,
  cmd: Extract<Command, { type: 'delivery.dispatch' }>,
): Decision {
  const actorMissing = checkActorExists(state, cmd.actor);
  if (actorMissing !== null) {
    return { ok: false, rejection: actorMissing };
  }
  if (cmd.actor !== 'system') {
    return reject('forbidden', "Only 'system' may dispatch deliveries");
  }

  const p = cmd.payload;
  const delivery = getById(state.deliveries, p.deliveryId);
  if (delivery === undefined) {
    return reject('not_found', `Delivery '${p.deliveryId}' does not exist`);
  }

  const stale = checkExpectedRev(cmd.expectedRev, delivery.rev, `Delivery '${delivery.id}'`);
  if (stale !== null) {
    return { ok: false, rejection: stale };
  }

  if (delivery.status !== 'queued') {
    return reject(
      'invalid_state',
      `Delivery '${delivery.id}' must be 'queued' to dispatch (current: '${delivery.status}')`,
    );
  }

  if (delivery.itemId !== undefined) {
    const item = getById(state.items, delivery.itemId);
    if (item === undefined || item.status !== 'open' || item.stop !== undefined) {
      return reject(
        'invalid_state',
        `Cannot dispatch delivery '${delivery.id}': item '${delivery.itemId}' is closed or stopped`,
      );
    }
  }

  if (p.attempt !== delivery.attempt + 1) {
    return reject(
      'invalid_state',
      `Expected attempt ${String(delivery.attempt + 1)} for delivery '${delivery.id}', got ${String(p.attempt)}`,
    );
  }

  if (p.payloadBytes > MAX_DELIVERY_PAYLOAD_BYTES) {
    return reject(
      'invalid_payload',
      `Delivery payloadBytes ${String(p.payloadBytes)} exceeds limit ${String(MAX_DELIVERY_PAYLOAD_BYTES)}`,
    );
  }

  const events: Event[] = [];
  const supersededIds = new Set<string>([delivery.id]);

  if (p.mode === 'steer') {
    if (p.hostSessionRef === undefined) {
      return reject('invalid_payload', "Delivery mode 'steer' requires hostSessionRef");
    }
    if (delivery.priority !== 'owner_urgent') {
      return reject('invalid_state', "Delivery mode 'steer' requires priority 'owner_urgent'");
    }
    if (hasSessionOwnerConflict(state, p.hostSessionRef, delivery.targetParty)) {
      return reject(
        'forbidden',
        `Host session '${p.hostSessionRef}' historically belongs to another party`,
      );
    }
    const inFlight = findInFlightBySession(state, p.hostSessionRef, delivery.id);
    if (inFlight.length !== 1) {
      return reject(
        'invalid_state',
        `Delivery mode 'steer' requires exactly one in-flight delivery on session '${p.hostSessionRef}'`,
      );
    }
    const prev = inFlight[0];
    if (prev === undefined || prev.targetParty !== delivery.targetParty) {
      return reject(
        'forbidden',
        `Cannot steer in-flight delivery belonging to another party on session '${p.hostSessionRef}'`,
      );
    }
    supersededIds.add(prev.id);
    events.push({
      type: 'delivery.finished',
      v: 1,
      at: cmd.at,
      causedBy: cmd.id,
      actor: cmd.actor,
      payload: {
        deliveryId: prev.id,
        finishKind: 'superseded',
      },
    });
  } else if (p.hostSessionRef !== undefined) {
    if (hasSessionOwnerConflict(state, p.hostSessionRef, delivery.targetParty)) {
      return reject(
        'forbidden',
        `Host session '${p.hostSessionRef}' historically belongs to another party`,
      );
    }
    const inFlight = findInFlightBySession(state, p.hostSessionRef, delivery.id);
    if (inFlight.length > 0) {
      return reject(
        'invalid_state',
        `Host session '${p.hostSessionRef}' already has an in-flight delivery`,
      );
    }
  }

  if (delivery.itemId !== undefined) {
    const conflicts = findInFlightByPartyItem(
      state,
      delivery.targetParty,
      delivery.itemId,
      supersededIds,
    );
    if (conflicts.length > 0) {
      return reject(
        'invalid_state',
        `Party '${delivery.targetParty}' already has an in-flight delivery for item '${delivery.itemId}'`,
      );
    }
  }

  events.push({
    type: 'delivery.dispatched',
    v: 1,
    at: cmd.at,
    causedBy: cmd.id,
    actor: cmd.actor,
    payload: {
      deliveryId: delivery.id,
      attempt: p.attempt,
      payloadHash: p.payloadHash,
      payloadBytes: p.payloadBytes,
      mode: p.mode,
      ...(p.hostSessionRef !== undefined ? { hostSessionRef: p.hostSessionRef } : {}),
    },
  });

  return ok(events);
}

export function handleDeliveryStart(
  state: State,
  policy: PolicyState,
  cmd: Extract<Command, { type: 'delivery.start' }>,
): Decision {
  const actorMissing = checkActorExists(state, cmd.actor);
  if (actorMissing !== null) {
    return { ok: false, rejection: actorMissing };
  }
  if (cmd.actor !== 'system') {
    return reject('forbidden', "Only 'system' may start deliveries");
  }

  const p = cmd.payload;
  const delivery = getById(state.deliveries, p.deliveryId);
  if (delivery === undefined) {
    return reject('not_found', `Delivery '${p.deliveryId}' does not exist`);
  }

  const stale = checkExpectedRev(cmd.expectedRev, delivery.rev, `Delivery '${delivery.id}'`);
  if (stale !== null) {
    return { ok: false, rejection: stale };
  }

  if (delivery.status !== 'dispatched') {
    return reject(
      'invalid_state',
      `Delivery '${delivery.id}' must be 'dispatched' to start (current: '${delivery.status}')`,
    );
  }

  if (delivery.hostSessionRef !== undefined && delivery.hostSessionRef !== p.hostSessionRef) {
    return reject(
      'invalid_state',
      `Delivery '${delivery.id}' was dispatched for session '${delivery.hostSessionRef}', not '${p.hostSessionRef}'`,
    );
  }

  if (hasSessionOwnerConflict(state, p.hostSessionRef, delivery.targetParty)) {
    return reject(
      'forbidden',
      `Host session '${p.hostSessionRef}' historically belongs to another party`,
    );
  }

  const otherInFlight = findInFlightBySession(state, p.hostSessionRef, delivery.id);
  if (otherInFlight.length > 0) {
    return reject(
      'invalid_state',
      `Host session '${p.hostSessionRef}' already has another in-flight delivery`,
    );
  }

  let inheritedRulesAckVersion: string | undefined;
  if (p.inheritRulesAckFrom !== undefined) {
    const src = getById(state.deliveries, p.inheritRulesAckFrom);
    if (
      src === undefined ||
      src.targetParty !== delivery.targetParty ||
      src.hostSessionRef !== p.hostSessionRef ||
      src.rulesAckVersion !== policy.version
    ) {
      return reject(
        'invalid_state',
        `Cannot inherit rules ack from delivery '${p.inheritRulesAckFrom}' for session '${p.hostSessionRef}'`,
      );
    }
    inheritedRulesAckVersion = policy.version;
  }

  return ok([
    {
      type: 'delivery.started',
      v: 1,
      at: cmd.at,
      causedBy: cmd.id,
      actor: cmd.actor,
      payload: {
        deliveryId: delivery.id,
        hostSessionRef: p.hostSessionRef,
        ...(p.hostTurnRef !== undefined ? { hostTurnRef: p.hostTurnRef } : {}),
        evidenceKind: p.evidenceKind,
        ...(inheritedRulesAckVersion !== undefined
          ? { rulesAckVersion: inheritedRulesAckVersion }
          : {}),
      },
    },
  ]);
}

export function handleDeliveryVerify(
  state: State,
  cmd: Extract<Command, { type: 'delivery.verify' }>,
): Decision {
  const actorMissing = checkActorExists(state, cmd.actor);
  if (actorMissing !== null) {
    return { ok: false, rejection: actorMissing };
  }
  if (cmd.actor !== 'system') {
    return reject('forbidden', "Only 'system' may verify deliveries");
  }

  const p = cmd.payload;
  const delivery = getById(state.deliveries, p.deliveryId);
  if (delivery === undefined) {
    return reject('not_found', `Delivery '${p.deliveryId}' does not exist`);
  }

  const stale = checkExpectedRev(cmd.expectedRev, delivery.rev, `Delivery '${delivery.id}'`);
  if (stale !== null) {
    return { ok: false, rejection: stale };
  }

  if (delivery.status !== 'dispatched') {
    return reject(
      'invalid_state',
      `Delivery '${delivery.id}' must be 'dispatched' to verify (current: '${delivery.status}')`,
    );
  }

  if (p.result === 'absent') {
    return ok([
      {
        type: 'delivery.verified',
        v: 1,
        at: cmd.at,
        causedBy: cmd.id,
        actor: cmd.actor,
        payload: {
          deliveryId: delivery.id,
          result: 'absent',
          ...(p.revertAttempt === true ? { revertAttempt: true } : {}),
        },
      },
    ]);
  }

  if (p.revertAttempt === true) {
    return reject('invalid_payload', "delivery.verify 'revertAttempt' is only valid when result is 'absent'");
  }

  const sessionRef = p.hostSessionRef ?? delivery.hostSessionRef;
  if (sessionRef === undefined) {
    return reject(
      'invalid_payload',
      "delivery.verify with result 'present' requires hostSessionRef",
    );
  }
  if (
    delivery.hostSessionRef !== undefined &&
    p.hostSessionRef !== undefined &&
    delivery.hostSessionRef !== p.hostSessionRef
  ) {
    return reject(
      'invalid_state',
      `Delivery '${delivery.id}' session mismatch: '${delivery.hostSessionRef}' vs '${p.hostSessionRef}'`,
    );
  }
  if (hasSessionOwnerConflict(state, sessionRef, delivery.targetParty)) {
    return reject('forbidden', `Host session '${sessionRef}' historically belongs to another party`);
  }
  const otherInFlight = findInFlightBySession(state, sessionRef, delivery.id);
  if (otherInFlight.length > 0) {
    return reject(
      'invalid_state',
      `Host session '${sessionRef}' already has another in-flight delivery`,
    );
  }

  return ok([
    {
      type: 'delivery.verified',
      v: 1,
      at: cmd.at,
      causedBy: cmd.id,
      actor: cmd.actor,
      payload: {
        deliveryId: delivery.id,
        result: 'present',
        hostSessionRef: sessionRef,
      },
    },
    {
      type: 'delivery.started',
      v: 1,
      at: cmd.at,
      causedBy: cmd.id,
      actor: cmd.actor,
      payload: {
        deliveryId: delivery.id,
        hostSessionRef: sessionRef,
        ...(p.hostTurnRef !== undefined ? { hostTurnRef: p.hostTurnRef } : {}),
        evidenceKind: 'transcript',
      },
    },
  ]);
}

export function handleDeliveryReport(
  state: State,
  cmd: Extract<Command, { type: 'delivery.report' }>,
): Decision {
  const actorMissing = checkActorExists(state, cmd.actor);
  if (actorMissing !== null) {
    return { ok: false, rejection: actorMissing };
  }

  const p = cmd.payload;
  const delivery = getById(state.deliveries, p.deliveryId);
  if (delivery === undefined) {
    return reject('not_found', `Delivery '${p.deliveryId}' does not exist`);
  }

  if (cmd.actor !== delivery.targetParty) {
    return reject(
      'forbidden',
      `Only targetParty '${delivery.targetParty}' may report receipt for delivery '${delivery.id}'`,
    );
  }

  const stale = checkExpectedRev(cmd.expectedRev, delivery.rev, `Delivery '${delivery.id}'`);
  if (stale !== null) {
    return { ok: false, rejection: stale };
  }

  if (delivery.status !== 'started') {
    return reject(
      'invalid_state',
      `Delivery '${delivery.id}' must be 'started' to report receipt (current: '${delivery.status}')`,
    );
  }

  if (delivery.itemId !== undefined) {
    const item = getById(state.items, delivery.itemId);
    if (item !== undefined && item.stop !== undefined) {
      return reject('invalid_state', `Cannot report receipt for stopped item '${item.id}'`);
    }
  }

  const obligationIds = uniqueSortedStrings(p.obligationIds ?? []);
  for (const obId of obligationIds) {
    if (!hasId(state.obligations, obId)) {
      return reject('not_found', `Obligation '${obId}' does not exist`, { obligationId: obId });
    }
  }

  const signalIds = uniqueSortedStrings(p.signalIds ?? []);
  for (const sigId of signalIds) {
    if (!hasId(state.signals, sigId)) {
      return reject('not_found', `Signal '${sigId}' does not exist`, { signalId: sigId });
    }
  }

  return ok([
    {
      type: 'delivery.reported',
      v: 1,
      at: cmd.at,
      causedBy: cmd.id,
      actor: cmd.actor,
      payload: {
        deliveryId: delivery.id,
        outcome: p.outcome,
        obligationIds,
        signalIds,
        noteHash: p.noteHash,
      },
    },
  ]);
}

export function handleDeliveryAckRules(
  state: State,
  policy: PolicyState,
  cmd: Extract<Command, { type: 'delivery.ackRules' }>,
): Decision {
  const actorMissing = checkActorExists(state, cmd.actor);
  if (actorMissing !== null) {
    return { ok: false, rejection: actorMissing };
  }

  const p = cmd.payload;
  const delivery = getById(state.deliveries, p.deliveryId);
  if (delivery === undefined) {
    return reject('not_found', `Delivery '${p.deliveryId}' does not exist`);
  }

  const stale = checkExpectedRev(cmd.expectedRev, delivery.rev, `Delivery '${delivery.id}'`);
  if (stale !== null) {
    return { ok: false, rejection: stale };
  }

  if (p.state === 'read') {
    if (cmd.actor !== delivery.targetParty) {
      return reject(
        'forbidden',
        `Only targetParty '${delivery.targetParty}' may acknowledge rules for delivery '${delivery.id}'`,
      );
    }
    if (delivery.status !== 'started') {
      return reject(
        'invalid_state',
        `Delivery '${delivery.id}' must be 'started' to acknowledge rules`,
      );
    }
    if (delivery.itemId !== undefined) {
      const item = getById(state.items, delivery.itemId);
      if (item !== undefined && item.stop !== undefined) {
        return reject('invalid_state', `Cannot acknowledge rules for stopped item '${item.id}'`);
      }
    }
    return ok([
      {
        type: 'delivery.rulesAckUpdated',
        v: 1,
        at: cmd.at,
        causedBy: cmd.id,
        actor: cmd.actor,
        payload: {
          deliveryId: delivery.id,
          state: 'read',
          rulesAckVersion: policy.version,
        },
      },
    ]);
  }

  if (cmd.actor !== 'system') {
    return reject('forbidden', "Only 'system' may mark rules acknowledgement stale");
  }
  if (delivery.hostSessionRef === undefined) {
    return reject(
      'invalid_state',
      `Delivery '${delivery.id}' has no hostSessionRef to invalidate rules ack`,
    );
  }

  return ok([
    {
      type: 'delivery.rulesAckUpdated',
      v: 1,
      at: cmd.at,
      causedBy: cmd.id,
      actor: cmd.actor,
      payload: {
        deliveryId: delivery.id,
        state: 'stale',
        hostSessionRef: delivery.hostSessionRef,
      },
    },
  ]);
}

export function handleDeliveryFinish(
  state: State,
  cmd: Extract<Command, { type: 'delivery.finish' }>,
): Decision {
  const actorMissing = checkActorExists(state, cmd.actor);
  if (actorMissing !== null) {
    return { ok: false, rejection: actorMissing };
  }
  if (cmd.actor !== 'system') {
    return reject('forbidden', "Only 'system' may finish deliveries");
  }

  const p = cmd.payload;
  const delivery = getById(state.deliveries, p.deliveryId);
  if (delivery === undefined) {
    return reject('not_found', `Delivery '${p.deliveryId}' does not exist`);
  }

  const stale = checkExpectedRev(cmd.expectedRev, delivery.rev, `Delivery '${delivery.id}'`);
  if (stale !== null) {
    return { ok: false, rejection: stale };
  }

  if (p.finishKind === 'completed') {
    if (delivery.status !== 'started') {
      return reject(
        'invalid_state',
        `Delivery '${delivery.id}' must be 'started' to finish as completed`,
      );
    }
    if (delivery.receiptRequired && delivery.receipt === undefined) {
      return reject(
        'invalid_state',
        `Delivery '${delivery.id}' requires a receipt before finishing as completed`,
      );
    }
  } else if (p.finishKind === 'no_receipt') {
    if (delivery.status !== 'started') {
      return reject(
        'invalid_state',
        `Delivery '${delivery.id}' must be 'started' to finish as no_receipt`,
      );
    }
    if (!delivery.receiptRequired || delivery.receipt !== undefined) {
      return reject(
        'invalid_state',
        `Delivery '${delivery.id}' is not missing a required receipt`,
      );
    }
  } else if (!isInFlightDelivery(delivery)) {
    return reject(
      'invalid_state',
      `Delivery '${delivery.id}' must be in-flight to finish as '${p.finishKind}'`,
    );
  }

  return ok([
    {
      type: 'delivery.finished',
      v: 1,
      at: cmd.at,
      causedBy: cmd.id,
      actor: cmd.actor,
      payload: {
        deliveryId: delivery.id,
        finishKind: p.finishKind,
      },
    },
  ]);
}

export function handleDeliveryFail(
  state: State,
  cmd: Extract<Command, { type: 'delivery.fail' }>,
): Decision {
  const actorMissing = checkActorExists(state, cmd.actor);
  if (actorMissing !== null) {
    return { ok: false, rejection: actorMissing };
  }
  if (cmd.actor !== 'system') {
    return reject('forbidden', "Only 'system' may fail deliveries");
  }

  const p = cmd.payload;
  const delivery = getById(state.deliveries, p.deliveryId);
  if (delivery === undefined) {
    return reject('not_found', `Delivery '${p.deliveryId}' does not exist`);
  }

  const stale = checkExpectedRev(cmd.expectedRev, delivery.rev, `Delivery '${delivery.id}'`);
  if (stale !== null) {
    return { ok: false, rejection: stale };
  }

  if (!isInFlightDelivery(delivery)) {
    return reject(
      'invalid_state',
      `Delivery '${delivery.id}' must be dispatched or started to fail (current: '${delivery.status}')`,
    );
  }

  return ok([
    {
      type: 'delivery.failed',
      v: 1,
      at: cmd.at,
      causedBy: cmd.id,
      actor: cmd.actor,
      payload: {
        deliveryId: delivery.id,
        failCode: p.failCode,
      },
    },
  ]);
}

export function handleDeliveryCancel(
  state: State,
  cmd: Extract<Command, { type: 'delivery.cancel' }>,
): Decision {
  const actorMissing = checkActorExists(state, cmd.actor);
  if (actorMissing !== null) {
    return { ok: false, rejection: actorMissing };
  }
  if (cmd.actor !== 'system' && !hasRole(state, cmd.actor, 'owner')) {
    return reject('forbidden', "Only 'system' or an 'owner' may cancel deliveries");
  }

  const p = cmd.payload;
  const delivery = getById(state.deliveries, p.deliveryId);
  if (delivery === undefined) {
    return reject('not_found', `Delivery '${p.deliveryId}' does not exist`);
  }

  const stale = checkExpectedRev(cmd.expectedRev, delivery.rev, `Delivery '${delivery.id}'`);
  if (stale !== null) {
    return { ok: false, rejection: stale };
  }

  if (!isNonTerminalDelivery(delivery)) {
    return reject(
      'invalid_state',
      `Delivery '${delivery.id}' is already terminal ('${delivery.status}')`,
    );
  }

  return ok([
    {
      type: 'delivery.cancelled',
      v: 1,
      at: cmd.at,
      causedBy: cmd.id,
      actor: cmd.actor,
      payload: {
        deliveryId: delivery.id,
        reasonCode: p.reasonCode,
      },
    },
  ]);
}
