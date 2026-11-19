import { checkActorExists, hasRole, ok, reject } from './helpers.js';
import { hasId } from './records.js';
import type { Command, Decision, State } from './schemas.js';

export function handlePolicyApply(
  _state: State,
  cmd: Extract<Command, { type: 'policy.apply' }>,
): Decision {
  if (cmd.actor !== 'system') {
    return reject('forbidden', "Only 'system' may apply policy");
  }
  return ok([
    {
      type: 'policy.applied',
      v: 1,
      at: cmd.at,
      causedBy: cmd.id,
      actor: cmd.actor,
      payload: {
        version: cmd.payload.version,
        params: {
          archiveAfterMs: cmd.payload.params.archiveAfterMs,
          reopenWindowMs: cmd.payload.params.reopenWindowMs,
          defaultClaimWindowMs: cmd.payload.params.defaultClaimWindowMs,
        },
      },
    },
  ]);
}

export function handlePartyRegister(
  state: State,
  cmd: Extract<Command, { type: 'party.register' }>,
): Decision {
  const actorMissing = checkActorExists(state, cmd.actor);
  if (actorMissing !== null) {
    return { ok: false, rejection: actorMissing };
  }

  if (cmd.actor !== 'system' && !hasRole(state, cmd.actor, 'owner')) {
    return reject('forbidden', "Only 'system' or an 'owner' party may register parties");
  }

  if (hasId(state.parties, cmd.payload.partyId)) {
    return reject('already_exists', `Party '${cmd.payload.partyId}' is already registered`, {
      partyId: cmd.payload.partyId,
    });
  }

  return ok([
    {
      type: 'party.registered',
      v: 1,
      at: cmd.at,
      causedBy: cmd.id,
      actor: cmd.actor,
      payload: {
        partyId: cmd.payload.partyId,
        kind: cmd.payload.kind,
        roles: [...cmd.payload.roles],
      },
    },
  ]);
}
