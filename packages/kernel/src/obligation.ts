import {
  checkActorExists,
  checkExpectedRev,
  checkPartyExists,
  hasRole,
  ok,
  reject,
} from './helpers.js';
import { getById, hasId } from './records.js';
import type {
  Actor,
  Command,
  CompletionBasis,
  Decision,
  Event,
  Obligation,
  Outcome,
  PolicyState,
  State,
} from './schemas.js';
import {
  MAX_OBLIGATION_DEPTH,
  getObligationLayer,
  getOpenChildObligationIds,
} from './state.js';

export function buildObligationCloseCascade(
  state: State,
  rootId: string,
  rootOutcome: Outcome,
  at: number,
  causedBy: string,
  actor: Actor,
  alreadyClosed: Set<string>,
): Event[] {
  const events: Event[] = [];
  if (alreadyClosed.has(rootId)) {
    return events;
  }
  alreadyClosed.add(rootId);
  events.push({
    type: 'obligation.closed',
    v: 1,
    at,
    causedBy,
    actor,
    payload: {
      obligationId: rootId,
      outcome: rootOutcome,
    },
  });

  let frontier: string[] = [rootId];
  while (frontier.length > 0) {
    const nextFrontier: string[] = [];
    for (const parentId of frontier) {
      const childIds = getOpenChildObligationIds(state, parentId);
      for (const childId of childIds) {
        if (!alreadyClosed.has(childId)) {
          alreadyClosed.add(childId);
          nextFrontier.push(childId);
          events.push({
            type: 'obligation.closed',
            v: 1,
            at,
            causedBy,
            actor,
            payload: {
              obligationId: childId,
              outcome: { kind: 'withdrawn', cause: 'parent_closed' },
            },
          });
        }
      }
    }
    frontier = nextFrontier;
  }

  return events;
}

export function isCompleted(ob: Obligation): boolean {
  if (ob.status !== 'closed' || ob.outcome === undefined) {
    return false;
  }
  return ob.outcome.kind === 'verified' || ob.outcome.kind === 'confirmed';
}

export function completionBasis(ob: Obligation): CompletionBasis {
  if (ob.status !== 'closed' || ob.outcome === undefined) {
    return null;
  }
  switch (ob.outcome.kind) {
    case 'verified':
    case 'confirmed':
    case 'defaulted':
      return ob.outcome.kind;
    case 'withdrawn':
    case 'dropped':
    case 'expired':
    case 'terminated':
      return null;
  }
}

export function handleObligationCreate(
  state: State,
  policy: PolicyState,
  cmd: Extract<Command, { type: 'obligation.create' }>,
): Decision {
  const p = cmd.payload;

  const actorMissing = checkActorExists(state, cmd.actor);
  if (actorMissing !== null) {
    return { ok: false, rejection: actorMissing };
  }

  const debtorMissing = checkPartyExists(state, p.debtor, 'debtor');
  if (debtorMissing !== null) {
    return { ok: false, rejection: debtorMissing };
  }

  const creditorMissing = checkPartyExists(state, p.creditor, 'creditor');
  if (creditorMissing !== null) {
    return { ok: false, rejection: creditorMissing };
  }

  if (p.onBehalfOf !== undefined) {
    const onBehalfMissing = checkPartyExists(state, p.onBehalfOf, 'onBehalfOf');
    if (onBehalfMissing !== null) {
      return { ok: false, rejection: onBehalfMissing };
    }
  }

  const ladder = p.ladder ?? [];
  for (const step of ladder) {
    if (step.to !== undefined) {
      const targetMissing = checkPartyExists(state, step.to, 'ladder.to');
      if (targetMissing !== null) {
        return { ok: false, rejection: targetMissing };
      }
    }
  }

  const item = getById(state.items, p.itemId);
  if (item === undefined) {
    return reject('not_found', `Item '${p.itemId}' does not exist`, { itemId: p.itemId });
  }

  const parentOb = p.parent !== undefined ? getById(state.obligations, p.parent) : undefined;
  if (p.parent !== undefined && parentOb === undefined) {
    return reject('not_found', `Parent obligation '${p.parent}' does not exist`, {
      parent: p.parent,
    });
  }

  const permitted =
    cmd.actor === 'system' ||
    cmd.actor === p.creditor ||
    cmd.actor === p.debtor ||
    hasRole(state, cmd.actor, 'owner') ||
    hasRole(state, cmd.actor, 'triage');
  if (!permitted) {
    return reject(
      'forbidden',
      'Only creditor, debtor, owner, triage, or system may create an obligation',
    );
  }

  if (hasId(state.obligations, p.obligationId)) {
    return reject('already_exists', `Obligation '${p.obligationId}' already exists`, {
      obligationId: p.obligationId,
    });
  }

  if (item.status !== 'open') {
    return reject('invalid_state', `Cannot create obligation under closed item '${item.id}'`);
  }

  if (parentOb !== undefined) {
    if (parentOb.itemId !== item.id) {
      return reject(
        'invalid_state',
        `Parent obligation '${parentOb.id}' belongs to a different item`,
      );
    }
    if (parentOb.status === 'closed') {
      return reject('invalid_state', `Parent obligation '${parentOb.id}' is already closed`);
    }
    if (parentOb.id === p.obligationId) {
      return reject('invalid_state', 'Obligation cannot be its own parent');
    }
    const parentLayer = getObligationLayer(state, parentOb.id);
    if (parentLayer >= MAX_OBLIGATION_DEPTH) {
      return reject(
        'invalid_state',
        `Obligation tree depth cannot exceed ${String(MAX_OBLIGATION_DEPTH)} layers`,
        { maxDepth: MAX_OBLIGATION_DEPTH, parentDepth: parentLayer },
      );
    }
  }

  const debtorParty = getById(state.parties, p.debtor);
  if (
    debtorParty !== undefined &&
    debtorParty.kind === 'external' &&
    ladder.some((step) => step.action === 'remind_debtor')
  ) {
    return reject(
      'invalid_state',
      "External debtor obligation ladder cannot contain 'remind_debtor'",
    );
  }

  return ok([
    {
      type: 'obligation.created',
      v: 1,
      at: cmd.at,
      causedBy: cmd.id,
      actor: cmd.actor,
      payload: {
        obligationId: p.obligationId,
        itemId: p.itemId,
        debtor: p.debtor,
        creditor: p.creditor,
        owes: p.owes,
        claimWindowMs: p.claimWindowMs ?? policy.params.defaultClaimWindowMs,
        ladder: ladder.map((step) => ({
          afterMs: step.afterMs,
          action: step.action,
          ...(step.to !== undefined ? { to: step.to } : {}),
        })),
        ...(p.onBehalfOf !== undefined ? { onBehalfOf: p.onBehalfOf } : {}),
        ...(p.parent !== undefined ? { parent: p.parent } : {}),
        ...(p.responseBudgetMs !== undefined ? { responseBudgetMs: p.responseBudgetMs } : {}),
        ...(p.outcomeBudgetMs !== undefined ? { outcomeBudgetMs: p.outcomeBudgetMs } : {}),
      },
    },
  ]);
}

export function handleObligationAcknowledge(
  state: State,
  cmd: Extract<Command, { type: 'obligation.acknowledge' }>,
): Decision {
  const actorMissing = checkActorExists(state, cmd.actor);
  if (actorMissing !== null) {
    return { ok: false, rejection: actorMissing };
  }
  const ob = getById(state.obligations, cmd.payload.obligationId);
  if (ob === undefined) {
    return reject('not_found', `Obligation '${cmd.payload.obligationId}' does not exist`);
  }
  if (cmd.actor !== ob.debtor) {
    return reject('forbidden', 'Only the debtor may acknowledge an obligation');
  }
  const stale = checkExpectedRev(cmd.expectedRev, ob.rev, `Obligation '${ob.id}'`);
  if (stale !== null) {
    return { ok: false, rejection: stale };
  }
  if (ob.status !== 'open') {
    return reject('invalid_state', `Obligation '${ob.id}' is '${ob.status}', expected 'open'`);
  }
  if (ob.respondedAt !== undefined) {
    return reject('invalid_state', `Obligation '${ob.id}' has already been responded to`);
  }

  return ok([
    {
      type: 'obligation.responded',
      v: 1,
      at: cmd.at,
      causedBy: cmd.id,
      actor: cmd.actor,
      payload: { obligationId: ob.id },
    },
  ]);
}

export function handleObligationSettle(
  state: State,
  cmd: Extract<Command, { type: 'obligation.settle' }>,
): Decision {
  const actorMissing = checkActorExists(state, cmd.actor);
  if (actorMissing !== null) {
    return { ok: false, rejection: actorMissing };
  }
  const ob = getById(state.obligations, cmd.payload.obligationId);
  if (ob === undefined) {
    return reject('not_found', `Obligation '${cmd.payload.obligationId}' does not exist`);
  }
  if (cmd.actor !== 'system') {
    return reject('forbidden', "Only 'system' may settle an obligation with verified evidence");
  }
  const stale = checkExpectedRev(cmd.expectedRev, ob.rev, `Obligation '${ob.id}'`);
  if (stale !== null) {
    return { ok: false, rejection: stale };
  }
  if (ob.status === 'closed') {
    return reject('invalid_state', `Obligation '${ob.id}' is already closed`);
  }

  return ok(
    buildObligationCloseCascade(
      state,
      ob.id,
      { kind: 'verified', evidence: cmd.payload.evidence },
      cmd.at,
      cmd.id,
      cmd.actor,
      new Set(),
    ),
  );
}

export function handleObligationClaim(
  state: State,
  cmd: Extract<Command, { type: 'obligation.claim' }>,
): Decision {
  const actorMissing = checkActorExists(state, cmd.actor);
  if (actorMissing !== null) {
    return { ok: false, rejection: actorMissing };
  }
  const ob = getById(state.obligations, cmd.payload.obligationId);
  if (ob === undefined) {
    return reject('not_found', `Obligation '${cmd.payload.obligationId}' does not exist`);
  }
  if (cmd.payload.source === 'debtor' && cmd.actor !== ob.debtor) {
    return reject('forbidden', "Debtor claim may only be sent by the obligation's debtor");
  }
  if (cmd.payload.source === 'inferred' && cmd.actor !== 'system') {
    return reject('forbidden', "Inferred claim may only be sent by 'system'");
  }
  const stale = checkExpectedRev(cmd.expectedRev, ob.rev, `Obligation '${ob.id}'`);
  if (stale !== null) {
    return { ok: false, rejection: stale };
  }
  if (ob.status !== 'open') {
    return reject('invalid_state', `Obligation '${ob.id}' is '${ob.status}', expected 'open'`);
  }

  return ok([
    {
      type: 'obligation.claimed',
      v: 1,
      at: cmd.at,
      causedBy: cmd.id,
      actor: cmd.actor,
      payload: {
        obligationId: ob.id,
        source: cmd.payload.source,
        ...(cmd.payload.note !== undefined ? { note: cmd.payload.note } : {}),
      },
    },
  ]);
}

export function handleObligationConfirm(
  state: State,
  cmd: Extract<Command, { type: 'obligation.confirm' }>,
): Decision {
  const actorMissing = checkActorExists(state, cmd.actor);
  if (actorMissing !== null) {
    return { ok: false, rejection: actorMissing };
  }
  const ob = getById(state.obligations, cmd.payload.obligationId);
  if (ob === undefined) {
    return reject('not_found', `Obligation '${cmd.payload.obligationId}' does not exist`);
  }
  if (cmd.actor !== ob.creditor && !hasRole(state, cmd.actor, 'owner')) {
    return reject('forbidden', 'Only the creditor or an owner may confirm an obligation');
  }
  const stale = checkExpectedRev(cmd.expectedRev, ob.rev, `Obligation '${ob.id}'`);
  if (stale !== null) {
    return { ok: false, rejection: stale };
  }
  if (ob.status !== 'claimed') {
    return reject('invalid_state', `Obligation '${ob.id}' is '${ob.status}', expected 'claimed'`);
  }

  return ok(
    buildObligationCloseCascade(
      state,
      ob.id,
      { kind: 'confirmed', by: cmd.actor },
      cmd.at,
      cmd.id,
      cmd.actor,
      new Set(),
    ),
  );
}

export function handleObligationDispute(
  state: State,
  cmd: Extract<Command, { type: 'obligation.dispute' }>,
): Decision {
  const actorMissing = checkActorExists(state, cmd.actor);
  if (actorMissing !== null) {
    return { ok: false, rejection: actorMissing };
  }
  const ob = getById(state.obligations, cmd.payload.obligationId);
  if (ob === undefined) {
    return reject('not_found', `Obligation '${cmd.payload.obligationId}' does not exist`);
  }
  const stale = checkExpectedRev(cmd.expectedRev, ob.rev, `Obligation '${ob.id}'`);
  if (stale !== null) {
    return { ok: false, rejection: stale };
  }
  if (ob.status !== 'claimed') {
    return reject('invalid_state', `Obligation '${ob.id}' is '${ob.status}', expected 'claimed'`);
  }
  if (cmd.actor === 'system') {
    // Spec 007 P1-1: system may dispute ONLY inferred claims and MUST supply an existing owner evidenceSignalId
    if (ob.claimSource !== 'inferred') {
      return reject(
        'forbidden',
        "System may only dispute obligations with claimSource 'inferred'",
      );
    }
    if (cmd.payload.evidenceSignalId === undefined) {
      return reject(
        'invalid_payload',
        'System dispute of an inferred claim requires evidenceSignalId',
      );
    }
    const evSig = getById(state.signals, cmd.payload.evidenceSignalId);
    if (evSig === undefined) {
      return reject(
        'not_found',
        `Evidence signal '${cmd.payload.evidenceSignalId}' does not exist`,
      );
    }
    if (evSig.contentType !== 'text' && evSig.contentType !== 'rich') {
      return reject(
        'invalid_payload',
        `Evidence signal '${cmd.payload.evidenceSignalId}' must be a text or rich signal, got '${evSig.contentType}'`,
      );
    }
  } else if (cmd.actor !== ob.creditor && !hasRole(state, cmd.actor, 'owner')) {
    return reject('forbidden', 'Only the creditor or an owner may dispute an obligation');
  }

  return ok([
    {
      type: 'obligation.disputed',
      v: 1,
      at: cmd.at,
      causedBy: cmd.id,
      actor: cmd.actor,
      payload: {
        obligationId: ob.id,
        reason: cmd.payload.reason,
        ...(cmd.payload.evidenceSignalId !== undefined
          ? { evidenceSignalId: cmd.payload.evidenceSignalId }
          : {}),
      },
    },
  ]);
}

export function handleObligationWithdraw(
  state: State,
  cmd: Extract<Command, { type: 'obligation.withdraw' }>,
): Decision {
  const actorMissing = checkActorExists(state, cmd.actor);
  if (actorMissing !== null) {
    return { ok: false, rejection: actorMissing };
  }
  const ob = getById(state.obligations, cmd.payload.obligationId);
  if (ob === undefined) {
    return reject('not_found', `Obligation '${cmd.payload.obligationId}' does not exist`);
  }
  if (cmd.actor !== ob.creditor) {
    return reject('forbidden', 'Only the creditor may withdraw an obligation');
  }
  const stale = checkExpectedRev(cmd.expectedRev, ob.rev, `Obligation '${ob.id}'`);
  if (stale !== null) {
    return { ok: false, rejection: stale };
  }
  if (ob.status === 'closed') {
    return reject('invalid_state', `Obligation '${ob.id}' is already closed`);
  }

  return ok(
    buildObligationCloseCascade(
      state,
      ob.id,
      { kind: 'withdrawn', cause: 'creditor' },
      cmd.at,
      cmd.id,
      cmd.actor,
      new Set(),
    ),
  );
}

export function handleObligationDrop(
  state: State,
  cmd: Extract<Command, { type: 'obligation.drop' }>,
): Decision {
  const actorMissing = checkActorExists(state, cmd.actor);
  if (actorMissing !== null) {
    return { ok: false, rejection: actorMissing };
  }
  const ob = getById(state.obligations, cmd.payload.obligationId);
  if (ob === undefined) {
    return reject('not_found', `Obligation '${cmd.payload.obligationId}' does not exist`);
  }
  if (cmd.actor !== ob.debtor) {
    return reject('forbidden', 'Only the debtor may drop an obligation');
  }
  const stale = checkExpectedRev(cmd.expectedRev, ob.rev, `Obligation '${ob.id}'`);
  if (stale !== null) {
    return { ok: false, rejection: stale };
  }
  if (ob.status === 'closed') {
    return reject('invalid_state', `Obligation '${ob.id}' is already closed`);
  }

  return ok(
    buildObligationCloseCascade(
      state,
      ob.id,
      { kind: 'dropped', reason: cmd.payload.reason },
      cmd.at,
      cmd.id,
      cmd.actor,
      new Set(),
    ),
  );
}

export function handleObligationTerminate(
  state: State,
  cmd: Extract<Command, { type: 'obligation.terminate' }>,
): Decision {
  const actorMissing = checkActorExists(state, cmd.actor);
  if (actorMissing !== null) {
    return { ok: false, rejection: actorMissing };
  }
  const ob = getById(state.obligations, cmd.payload.obligationId);
  if (ob === undefined) {
    return reject('not_found', `Obligation '${cmd.payload.obligationId}' does not exist`);
  }
  if (!hasRole(state, cmd.actor, 'owner')) {
    return reject('forbidden', 'Only an owner may terminate an obligation');
  }
  const stale = checkExpectedRev(cmd.expectedRev, ob.rev, `Obligation '${ob.id}'`);
  if (stale !== null) {
    return { ok: false, rejection: stale };
  }
  if (ob.status === 'closed') {
    return reject('invalid_state', `Obligation '${ob.id}' is already closed`);
  }

  return ok(
    buildObligationCloseCascade(
      state,
      ob.id,
      { kind: 'terminated', by: cmd.actor },
      cmd.at,
      cmd.id,
      cmd.actor,
      new Set(),
    ),
  );
}

export function handleObligationDelegate(
  state: State,
  policy: PolicyState,
  cmd: Extract<Command, { type: 'obligation.delegate' }>,
): Decision {
  const actorMissing = checkActorExists(state, cmd.actor);
  if (actorMissing !== null) {
    return { ok: false, rejection: actorMissing };
  }
  const ob = getById(state.obligations, cmd.payload.obligationId);
  if (ob === undefined) {
    return reject('not_found', `Obligation '${cmd.payload.obligationId}' does not exist`);
  }
  const toParty = getById(state.parties, cmd.payload.to);
  if (toParty === undefined) {
    return reject('not_found', `Target party '${cmd.payload.to}' is not registered`);
  }

  const permitted =
    cmd.actor === ob.debtor ||
    hasRole(state, cmd.actor, 'owner') ||
    hasRole(state, cmd.actor, 'triage');
  if (!permitted) {
    return reject('forbidden', 'Only debtor, owner, or triage may delegate an obligation');
  }

  const stale = checkExpectedRev(cmd.expectedRev, ob.rev, `Obligation '${ob.id}'`);
  if (stale !== null) {
    return { ok: false, rejection: stale };
  }

  if (hasId(state.obligations, cmd.payload.ackObligationId)) {
    return reject(
      'already_exists',
      `Ack obligation '${cmd.payload.ackObligationId}' already exists`,
    );
  }

  if (ob.status !== 'open') {
    return reject('invalid_state', `Obligation '${ob.id}' is '${ob.status}', expected 'open'`);
  }
  const currentLayer = getObligationLayer(state, ob.id);
  if (currentLayer >= MAX_OBLIGATION_DEPTH) {
    return reject(
      'invalid_state',
      `Cannot delegate obligation at maximum tree depth (${String(MAX_OBLIGATION_DEPTH)})`,
      { maxDepth: MAX_OBLIGATION_DEPTH, obligationDepth: currentLayer },
    );
  }
  if (cmd.payload.to === ob.debtor) {
    return reject('invalid_state', 'Cannot delegate obligation to its current debtor');
  }
  if (cmd.payload.to === ob.creditor) {
    return reject('invalid_state', 'Cannot delegate obligation to its creditor');
  }
  if (
    toParty.kind === 'external' &&
    ob.ladder.some((step) => step.action === 'remind_debtor')
  ) {
    return reject(
      'invalid_state',
      "Cannot delegate obligation with 'remind_debtor' ladder step to an external party",
    );
  }

  return ok([
    {
      type: 'obligation.delegated',
      v: 1,
      at: cmd.at,
      causedBy: cmd.id,
      actor: cmd.actor,
      payload: {
        obligationId: ob.id,
        from: ob.debtor,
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
        itemId: ob.itemId,
        debtor: cmd.payload.to,
        creditor: ob.debtor,
        owes: 'handover_ack',
        parent: ob.id,
        claimWindowMs: policy.params.defaultClaimWindowMs,
        ladder: [],
      },
    },
  ]);
}

export function handleObligationAssign(
  state: State,
  cmd: Extract<Command, { type: 'obligation.assign' }>,
): Decision {
  const actorMissing = checkActorExists(state, cmd.actor);
  if (actorMissing !== null) {
    return { ok: false, rejection: actorMissing };
  }
  const ob = getById(state.obligations, cmd.payload.obligationId);
  if (ob === undefined) {
    return reject('not_found', `Obligation '${cmd.payload.obligationId}' does not exist`);
  }
  const toMissing = checkPartyExists(state, cmd.payload.to, 'to');
  if (toMissing !== null) {
    return { ok: false, rejection: toMissing };
  }
  if (cmd.actor !== ob.creditor && !hasRole(state, cmd.actor, 'owner')) {
    return reject('forbidden', 'Only creditor or owner may reassign creditor');
  }
  const stale = checkExpectedRev(cmd.expectedRev, ob.rev, `Obligation '${ob.id}'`);
  if (stale !== null) {
    return { ok: false, rejection: stale };
  }
  if (ob.status !== 'open') {
    return reject('invalid_state', `Obligation '${ob.id}' is '${ob.status}', expected 'open'`);
  }
  if (cmd.payload.to === ob.creditor) {
    return reject('invalid_state', 'Target party is already the creditor');
  }
  if (cmd.payload.to === ob.debtor) {
    return reject('invalid_state', 'Creditor cannot be set equal to debtor');
  }

  return ok([
    {
      type: 'obligation.assigned',
      v: 1,
      at: cmd.at,
      causedBy: cmd.id,
      actor: cmd.actor,
      payload: {
        obligationId: ob.id,
        from: ob.creditor,
        to: cmd.payload.to,
      },
    },
  ]);
}
