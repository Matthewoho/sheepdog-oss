import { checkActorExists, checkPartyExists, ok, reject } from './helpers.js';
import { getById } from './records.js';
import type { Command, Decision, State } from './schemas.js';

export function handleSessionBind(
  state: State,
  cmd: Extract<Command, { type: 'session.bind' }>,
): Decision {
  const actorMissing = checkActorExists(state, cmd.actor);
  if (actorMissing !== null) {
    return { ok: false, rejection: actorMissing };
  }
  if (cmd.actor !== 'system') {
    return reject('forbidden', "Only 'system' may bind sessions");
  }

  const p = cmd.payload;
  const partyMissing = checkPartyExists(state, p.partyId, 'partyId');
  if (partyMissing !== null) {
    return { ok: false, rejection: partyMissing };
  }
  const party = getById(state.parties, p.partyId);
  if (party === undefined || party.kind === 'external') {
    return reject('invalid_state', `Cannot bind session to external party '${p.partyId}'`);
  }

  const existing = getById(state.sessions, p.hostSessionRef);
  if (existing !== undefined && existing.partyId !== p.partyId) {
    return reject(
      'invariant',
      `Session '${p.hostSessionRef}' is already bound to party '${existing.partyId}'`,
      { hostSessionRef: p.hostSessionRef, ownerParty: existing.partyId },
    );
  }

  return ok([
    {
      type: 'session.bound',
      v: 1,
      at: cmd.at,
      causedBy: cmd.id,
      actor: cmd.actor,
      payload: {
        partyId: p.partyId,
        hostKind: p.hostKind,
        hostSessionRef: p.hostSessionRef,
        lifecycle: p.lifecycle,
        ...(p.model !== undefined ? { model: p.model } : {}),
        ...(p.reminder !== undefined ? { reminder: p.reminder } : {}),
      },
    },
  ]);
}

export function handleSessionClose(
  state: State,
  cmd: Extract<Command, { type: 'session.close' }>,
): Decision {
  const actorMissing = checkActorExists(state, cmd.actor);
  if (actorMissing !== null) {
    return { ok: false, rejection: actorMissing };
  }
  if (cmd.actor !== 'system') {
    return reject('forbidden', "Only 'system' may close sessions");
  }

  const p = cmd.payload;
  const existing = getById(state.sessions, p.hostSessionRef);
  if (existing === undefined) {
    return reject('not_found', `Session '${p.hostSessionRef}' is not bound`, {
      hostSessionRef: p.hostSessionRef,
    });
  }
  if (existing.status === 'closed') {
    return ok([]);
  }

  return ok([
    {
      type: 'session.closed',
      v: 1,
      at: cmd.at,
      causedBy: cmd.id,
      actor: cmd.actor,
      payload: {
        hostSessionRef: p.hostSessionRef,
        ...(p.reason !== undefined ? { reason: p.reason } : {}),
      },
    },
  ]);
}
